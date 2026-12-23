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
  let localAccess = "owner";
  const sends = [];
  const deskAnswers = [];
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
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
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, lanEnabled: false, localAccess, allowedTeams: ["vibesquad", "other"] } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: openLogs } })],
        ["**/__vibesquad/decisions/answer", route => { deskAnswers.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true, results: [{ id: "ny-independent", choice: "lean", status: "delivered" }] } }); }],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries, hasOlder: false } })],
        ["**/__vibesquad/runner/agents/rn-overlord/input", route => {
          const { text } = route.request().postDataJSON();
          sends.push(text);
          if (sends.length === 1) return route.fulfill({ status: 409, json: { error: "Recipient offline" } });
          entries.push(row(text, entries.length, "user_message"));
          return route.fulfill({ json: { ok: true } });
        }],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Ausage",
    });

    const chat = page.getByRole("region", { name: "Overlord chat" });
    const needs = page.getByTestId("shell-v2-right-stack").getByRole("region", { name: "Needs you" });
    const stack = chat.getByTestId("decision-sticky-stack");
    const mirrors = needs.getByTestId("needs-you-chat-decision");
    const timeline = chat.locator(".timeline");
    // Desktop (L1): the Overlord's decisions are folded rows in the rail's Needs you, not a docked stack over the transcript.
    await mirrors.first().waitFor();
    assert.equal(await stack.count(), 0);
    assert.deepEqual((await mirrors.locator(".shell-v2-right-fold-text").allTextContents()).sort(), ["Newer choice", "Older choice"]);
    assert.equal(await mirrors.count(), 2);
    assert.equal(await needs.getByText(log.ask).count(), 0);
    await timeline.evaluate(el => { el.scrollTop = 0; });
    const rowsY = (await mirrors.first().boundingBox()).y;
    const scrollTop = await timeline.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; });
    assert.ok(scrollTop > 0, "fixture has a scrollable transcript");
    assert.equal((await mirrors.first().boundingBox()).y, rowsY, "the rows stay put while the transcript scrolls");
    assert.ok(rowsY < (await timeline.boundingBox()).y);

    const badgeLayout = [];
    const safeAreaInsets = await page.context().newCDPSession(page);
    await safeAreaInsets.send("Emulation.setSafeAreaInsetsOverride", {
      insets: { left: 12, right: 12, bottom: 20 },
    });
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: width === 320 ? 700 : 844 });
      const tabs = page.getByRole("tablist", { name: "Cockpit" }).getByRole("tab");
      await tabs.nth(2).locator(".shell-v2-decide-count").waitFor();
      await page.waitForFunction(() => document.querySelector('[role="tablist"][aria-label="Cockpit"]')?.querySelectorAll('[role="tab"]')[2]?.querySelector(".shell-v2-decide-count")?.textContent?.trim() === "3");
      assert.equal(await tabs.count(), 4);
      await tabs.nth(3).click();
      await page.getByRole("region", { name: "Projects" }).getByText(/3 need you/).waitFor();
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
      await tabs.nth(0).click();
    }
    await safeAreaInsets.send("Emulation.setSafeAreaInsetsOverride", { insets: {} });
    await safeAreaInsets.detach();
    const phone = page.getByTestId("phone-cockpit");
    await phone.getByTestId("phone-tab-overlord").click();
    const phoneStack = phone.getByTestId("decision-sticky-stack");
    await phoneStack.getByTestId("decision-sticky-count").getByText("2", { exact: true }).waitFor();
    const insets = await page.addStyleTag({ content: ".phone-cockpit { padding-inline: 16px; padding-bottom: 20px; }" });
    assert.ok(await phoneStack.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await insets.evaluate(el => el.remove());
    await page.setViewportSize({ width: 1920, height: 1080 });
    await mirrors.first().waitFor();
    assert.equal(await mirrors.count(), 2);

    // A folded row opens in place to its card, and hiding the chat does not take the rows with it.
    const olderRow = mirrors.filter({ hasText: "Older choice" });
    const olderFold = olderRow.getByRole("button", { name: "Older choice" });
    assert.equal(await olderFold.getAttribute("aria-expanded"), "false");
    assert.equal(await olderRow.getByTestId("decision-card-pin").isVisible(), false);
    await chat.getByRole("button", { name: "Minimize chat" }).click();
    await olderFold.click();
    assert.equal(await olderFold.getAttribute("aria-expanded"), "true");
    await olderRow.getByTestId("decision-card-pin").waitFor();

    // B6: the Direction tab is gone from the cockpit; the queue lives on as Needs you cards, and the Decision Desk
    // stays reachable by URL (the rail has no scope switch).
    assert.equal(await page.locator("#station-tab-direction").count(), 0, "no Direction tab in the cockpit strip");
    assert.equal(await page.getByTestId("shell-v2-decide-open").count(), 0, "no Decide button in the cockpit header");
    const railCount = async n => needs.locator(".shell-v2-right-count").getByText(String(n), { exact: true }).waitFor();
    await railCount(3);
    const usagePanel = page.getByTestId("shell-v2-station-panel").and(page.getByRole("region", { name: "Usage", exact: true }));
    await usagePanel.waitFor();
    assert.equal(await page.locator(".shell-v2-project-rail").getByRole("link", { name: /^Decide/ }).count(), 0, "no Decide link in the cockpit rail");
    // The rail has no scope switch (one Needs you); the classic all-projects desk is reached by its own URL.
    assert.equal(await needs.getByRole("button", { name: "All projects" }).count(), 0, "no All projects control in the rail");
    assert.equal(await page.getByTestId("boring-decision-desk").count(), 0, "the cockpit stays the cockpit");
    const cockpitUrl = page.url();
    await page.goto(new URL("?view=decisions", cockpitUrl).href);
    const panel = page.getByTestId("boring-decision-desk");
    await panel.waitFor();
    await panel.getByText(independent.ask, { exact: true }).waitFor();
    assert.equal(await panel.locator(".boring-decision-squad-label > span").first().innerText(), "Project");
    // The rail's Needs you list is where a logged mirror of a chat decision must not double-show.
    assert.equal(await needs.getByText(log.ask).count(), 0);
    assert.deepEqual({
      tile: Number(await page.getByRole("button", { name: /^Project, 3 need you/ }).locator(".shell-v2-rail-badge").innerText()),
      needs: Number(await panel.getByTestId("boring-needs-you-count").innerText()),
      badgeLayout,
    }, {
      tile: 3,
      needs: 3,
      badgeLayout: [{ aligned: true, fits: true }, { aligned: true, fits: true }],
    });
    // Chat decisions are Needs you cards now, so the all-projects desk lists only logged choices (no queue cards).
    assert.equal(await panel.getByTestId("decision-card-queue").count(), 0);

    for (const width of [2560, 1024, 320, 390, 1920]) {
      await page.setViewportSize({ width, height: 1080 });
      let active;
      if (width <= 390) {
        // The phone has no Direction tab: reach the queue from the Needs you entry, in the project, not the all-projects desk.
        if (page.url().includes("view=decisions")) await page.goto(cockpitUrl);
        await page.getByRole("tab", { name: /Needs you/ }).click();
        await phone.getByRole("button", { name: "Open chat-only items" }).click();
        active = phone.getByRole("region", { name: "Chat-only items" });
      } else {
        // Decide by URL, not by the panel: the phone queue region embeds a decision-desk node that lingers for a frame after the resize.
        if (!page.url().includes("view=decisions")) await page.goto(new URL("?view=decisions", cockpitUrl).href);
        active = panel;
      }
      if (width <= 390) await active.getByTestId("decision-card-queue").first().waitFor();
      else await active.waitFor();
      if (width > 390) await active.locator('[data-testid^="boring-decision-input-"]').first().waitFor();
      if (width <= 390) {
        // Chat offers answer in the rail, so nothing is queued here: the batch box is absent instead of floating over the phone.
        assert.equal(await active.getByTestId("boring-decision-bar").count(), 0);
        assert.equal(await active.getByRole("heading", { name: "Decisions", exact: true }).evaluate(el => getComputedStyle(el).whiteSpace), "nowrap");
      }
      const safeArea = await page.addStyleTag({ content: ".shell-v2-direction-body, .boring-decision-desk { padding-inline: 16px; padding-bottom: 20px; }" });
      for (const theme of ["dark", "light"]) {
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        // idea-3424: the cards are answerable where they are shown, with no link out to the rail.
        if (width > 390) assert.ok(await active.locator('[data-testid^="boring-decision-lean-"], [data-testid^="boring-decision-alt-"]').count() > 0, `option buttons inline on the Decisions page at ${width} ${theme}`);
        assert.equal(await active.getByText("Answer in the right rail").count(), 0, "no rail link");
        assert.equal(await active.getByTestId("decision-answer-in-rail").count(), 0);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `viewport width ${width}, ${theme}`);
        const overflow = width > 390 ? [] : await active.locator(".boring-decision-desk").evaluate(el => {
          if (el.scrollWidth <= el.clientWidth + 1) return [];
          const edge = el.getBoundingClientRect().right;
          return [...el.querySelectorAll("*")].filter(node => node.getBoundingClientRect().right > edge + 1)
            .map(node => node.className || node.tagName).slice(0, 15);
        });
        assert.deepEqual(overflow, [], `queue width ${width}, ${theme}`);
        const overlaps = await active.evaluate(region => {
          const boxes = [...region.querySelectorAll("button, input, textarea, a[href], summary")]
            .filter(control => control.getClientRects().length && getComputedStyle(control).visibility === "visible")
            .map(control => ({ control, rect: control.getBoundingClientRect() }))
            .filter(({ control, rect }) => {
              // The sticky Send bar can cover scrolled content. Compare the controls a pointer can reach.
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
        assert.deepEqual(overlaps, [], `queue control overlap at ${width}, ${theme}`);

      }
      await safeArea.evaluate(el => el.remove());
    }

    // idea-3424: on the Decisions page itself, a card's option button plus Send answers it there (same POST One Chat's cards resolve through), with no rail link.
    await page.setViewportSize({ width: 1920, height: 1080 });
    await panel.getByTestId("boring-decision-lean-ny-independent").click();
    await panel.getByTestId("boring-decision-send-btn").click();
    for (let i = 0; i < 100 && !deskAnswers.length; i++) await page.waitForTimeout(100);
    assert.equal(deskAnswers.length, 1, "the Decisions page sent the answer itself");
    assert.equal(await page.getByText("Answer in the right rail").count(), 0);

    // The answer (retry, delivery, history) happens on the Needs you card in the rail; back from the desk to the project.
    if (await panel.count()) await page.goto(cockpitUrl);
    await needs.waitFor();
    const older = mirrors.filter({ hasText: "Older choice" });
    await older.getByRole("button", { name: "Older choice" }).waitFor();
    const olderHead = older.getByRole("button", { name: "Older choice" });
    if (await olderHead.getAttribute("aria-expanded") !== "true") await olderHead.click();
    // Rail unfolds from a window event (state update, then paint): wait for the DOM condition, don't sample it once.
    await older.locator('button[aria-expanded="true"]').filter({ hasText: "Older choice" }).waitFor({ timeout: 10_000 });
    await older.getByTestId("decision-more").click();
    const alt = older.getByRole("button", { name: "Hold the first path" });
    await alt.click();
    await older.getByRole("alert").getByText(/Recipient offline/).waitFor();
    assert.equal(await mirrors.count(), 2);
    await alt.evaluate(button => { button.click(); button.click(); });
    await railCount(2);
    await mirrors.getByText("Older choice").waitFor({ state: "detached" });
    assert.equal(await mirrors.count(), 1);
    await timeline.getByTestId("decision-card-history").getByText("Older choice").waitFor();

    const newer = mirrors.filter({ hasText: "Newer choice" });
    if (await newer.getByRole("button", { name: "Newer choice" }).getAttribute("aria-expanded") !== "true") await newer.getByRole("button", { name: "Newer choice" }).click();
    await newer.getByTestId("decision-do").click();
    await railCount(1);
    await stack.waitFor({ state: "detached" });
    await mirrors.first().waitFor({ state: "detached" });
    await timeline.getByTestId("decision-card-history").getByText("Newer choice").waitFor();
    assert.equal(await needs.getByText(log.ask).count(), 0);
    assert.deepEqual(sends, [
      "Not the recommended fix. Do this instead: Hold the first path",
      "Not the recommended fix. Do this instead: Hold the first path",
      "Approved: Take the second path. Go ahead.",
    ]);
    // A stale logged mirror must not hide the original asker's separate attention row.
    await page.evaluate(agents => window.emitRunner({ kind: "roster", agents }), [agent, worker]);
    await needs.getByText("Confirm the follow-up").waitFor();
    await railCount(2);

    const otherProject = { ...independent, id: "ny-other", squad: "other", ask: "Other project choice" };
    openLogs.push(otherProject);
    await page.reload();
    await timeline.getByTestId("decision-card-history").getByText("Older choice").waitFor();
    assert.equal(await stack.count(), 0);
    // One number: the rail count is the portfolio Decide total, so the other project's ask counts and shows only as the elsewhere line.
    await railCount(2);
    await needs.getByText(independent.ask).waitFor();
    assert.equal(await needs.getByText(otherProject.ask).count(), 0);
    assert.match(await needs.getByTestId("needs-you-elsewhere").innerText(), /^1 more in other lanes\/projects → Decision Desk$/);
    // Only chat and live agent attention remain in this project and the portfolio.
    openLogs.length = 0;
    entries.push(row(decision("Chat-only choice", "Try it", "Hold it"), entries.length));
    await page.reload();
    await page.waitForFunction(() => typeof window.emitRunner === "function");
    await page.evaluate(agents => window.emitRunner({ kind: "roster", agents }), [agent, worker]);
    await railCount(2);
    await needs.getByRole("button", { name: "Chat-only choice" }).waitFor();
    await needs.getByText("Confirm the follow-up").waitFor();
    // The same Needs you rows stay put while the station changes (no Direction panel to open or close).
    await page.locator("#station-tab-try").click();
    await needs.getByRole("button", { name: "Chat-only choice" }).waitFor();

    await page.setViewportSize({ width: 320, height: 700 });
    const phoneDecide = page.getByRole("tab", { name: /Needs you/ });
    await phoneDecide.click();
    await page.evaluate(agents => window.emitRunner({ kind: "roster", agents }), [agent, worker]);
    await phoneDecide.locator(".shell-v2-decide-count").getByText("2", { exact: true }).waitFor();
    const actions = phone.getByTestId("phone-actions");
    await actions.getByText("2 chat-only items", { exact: true }).waitFor();
    assert.equal(await actions.getByText("No open decisions.", { exact: true }).count(), 0);
    assert.equal(await phone.getByText(/Direction/).count(), 0, "the phone never says Direction, even with chat-only items");
    await actions.getByRole("button", { name: "Open chat-only items" }).click();
    await phone.getByRole("region", { name: "Chat-only items" }).getByText("Chat-only choice", { exact: true }).waitFor();

    await page.setViewportSize({ width: 1920, height: 1080 });
    openLogs.push(independent);
    localAccess = "read-only";
    await page.reload();
    // Read-only owners get no Needs you list at all. The region can flash for a frame before the access flag arrives, so wait for it to be gone instead of for it to show.
    await page.getByTestId("shell-v2-right-stack").waitFor();
    await needs.waitFor({ state: "detached" });
    assert.equal(await page.locator("#station-tab-direction").count(), 0);
    assert.equal(await page.getByTestId("shell-v2-decide-open").count(), 0);
    assert.equal(await needs.getByRole("button", { name: /^(Allow|Deny|Approve|Hold)/ }).count(), 0, "read-only owners get no answer controls");

    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.equal(await page.getByRole("tab", { name: /Direction|Decide/ }).count(), 0, "no Direction or Decide tab on the phone");
    await page.getByRole("tab", { name: /Needs you/ }).click();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));

    await phoneDecide.click();
    await phone.getByText("Needs you is available to the owner with editing enabled.").waitFor();
    assert.equal(await phone.getByRole("tabpanel").getByRole("button").count(), 0);
    assert.equal(await phoneDecide.locator(".shell-v2-decide-count").count(), 0);

    localAccess = "bug-tester";
    await page.reload();
    await page.getByTestId("tester-cockpit").waitFor();
    assert.equal(await page.locator("#station-tab-direction, #shell-v2-phone-tab-direction").count(), 0);
  });
});
