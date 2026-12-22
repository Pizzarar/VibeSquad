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

test("Overlord decisions stay docked, mirror into Direction queue and Needs you, and move into history after a successful reply", {
  skip: browserSkipReason({ pw, exe }), timeout: 120_000,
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
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, lanEnabled: false, localAccess, allowedTeams: ["vibesquad", "other"] } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: openLogs } })],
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
      await tabs.nth(2).locator(".shell-v2-decide-count").getByText("3", { exact: true }).waitFor();
      assert.equal(await tabs.nth(3).locator(".shell-v2-decide-count").innerText(), "3");
      await tabs.nth(4).click();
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

    const direction = page.locator("#station-tab-direction");
    const center = page.locator(".shell-v2-cockpit-center");
    const panel = center.getByTestId("shell-v2-station-panel");
    const directionBadge = direction.locator(".shell-v2-decide-count");
    await directionBadge.getByText("3", { exact: true }).waitFor();
    assert.equal(await needs.locator(".shell-v2-right-count").innerText(), "3");
    const usagePanel = panel.and(page.getByRole("region", { name: "Usage", exact: true }));
    await usagePanel.waitFor();
    await direction.click();
    await panel.getByTestId("boring-decision-desk").waitFor();
    assert.equal(await usagePanel.count(), 0);
    await panel.getByText(independent.ask, { exact: true }).waitFor();
    assert.equal(await panel.locator(".boring-decision-squad-label > span").first().innerText(), "Project");
    assert.equal(await panel.getByText(log.ask, { exact: true }).count(), 0);
    assert.deepEqual({
      tile: Number(await page.getByRole("button", { name: /^Project, 3 need you/ }).locator(".shell-v2-rail-badge").innerText()),
      needs: Number(await panel.getByTestId("boring-needs-you-count").innerText()),
      railDecideLinks: await page.locator(".shell-v2-project-rail").getByRole("link", { name: /^Decide/ }).count(),
      decide: Number(await page.getByTestId("shell-v2-decide-open").locator(".shell-v2-decide-count").innerText()),
      badgeLayout,
    }, {
      tile: 3,
      needs: await panel.locator(".boring-needs-item").count(),
      railDecideLinks: 0,
      decide: 3,
      badgeLayout: [{ aligned: true, fits: true }, { aligned: true, fits: true }],
    });
    assert.equal(await panel.getByTestId("decision-card-queue").count(), 2);

    for (const width of [2560, 1024, 320, 390, 1920]) {
      await page.setViewportSize({ width, height: 1080 });
      let active;
      if (width <= 390) {
        await page.getByRole("tab", { name: /Direction/ }).click();
        active = phone.getByRole("region", { name: "Direction queue" });
      } else {
        if (width === 1024) {
          await page.keyboard.press("Escape");
          await page.locator(".shell-v2-cockpit-stations > summary").click();
          await direction.click();
        } else if (await direction.getAttribute("aria-pressed") !== "true") {
          await direction.click();
        }
        active = panel;
      }
      await active.getByTestId("decision-card-queue").first().waitFor();
      if (width <= 390) {
        // Chat offers answer in the rail, so nothing is queued here: the batch box is absent instead of floating over the phone.
        assert.equal(await active.getByTestId("boring-decision-bar").count(), 0);
        assert.equal(await active.getByRole("heading", { name: "Decisions", exact: true }).evaluate(el => getComputedStyle(el).whiteSpace), "nowrap");
      }
      const safeArea = await page.addStyleTag({ content: ".shell-v2-direction-body { padding-inline: 16px; padding-bottom: 20px; }" });
      for (const theme of ["dark", "light"]) {
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        // Direction no longer carries answer controls: its queue cards link to the rail.
        const control = active.getByTestId("decision-answer-in-rail").first();
        await control.click({ trial: true });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `viewport width ${width}, ${theme}`);
        const overflow = await active.locator(".boring-decision-desk").evaluate(el => {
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

    // Direction's card links to the rail; the answer itself (retry, delivery, history) happens in the rail row.
    const directionOlder = panel.getByTestId("decision-card-queue").filter({ hasText: "Older choice" });
    assert.equal(await directionOlder.getByTestId("decision-do").count(), 0, "no answer controls in Direction");
    await directionOlder.getByTestId("decision-answer-in-rail").click();
    const older = mirrors.filter({ hasText: "Older choice" });
    await older.getByRole("button", { name: "Older choice" }).waitFor();
    // The reveal lands one effect after the row mounts.
    await older.getByRole("button", { name: "Older choice", expanded: true }).waitFor({ timeout: 3000 });
    await older.getByTestId("decision-more").click();
    const alt = older.getByRole("button", { name: "Hold the first path" });
    await alt.click();
    await older.getByRole("alert").getByText(/Recipient offline/).waitFor();
    assert.equal(await mirrors.count(), 2);
    await alt.evaluate(button => { button.click(); button.click(); });
    await directionBadge.getByText("2", { exact: true }).waitFor();
    await mirrors.getByText("Older choice").waitFor({ state: "detached" });
    assert.equal(await mirrors.count(), 1);
    await timeline.getByTestId("decision-card-history").getByText("Older choice").waitFor();

    const newer = mirrors.filter({ hasText: "Newer choice" });
    if (await newer.getByRole("button", { name: "Newer choice" }).getAttribute("aria-expanded") !== "true") await newer.getByRole("button", { name: "Newer choice" }).click();
    await newer.getByTestId("decision-do").click();
    await directionBadge.getByText("1", { exact: true }).waitFor();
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
    await panel.getByText("Confirm the follow-up", { exact: true }).waitFor();
    assert.equal(await panel.getByTestId("boring-needs-you-count").innerText(), "1");
    await directionBadge.getByText("2", { exact: true }).waitFor();

    const otherProject = { ...independent, id: "ny-other", squad: "other", ask: "Other project choice" };
    openLogs.push(otherProject);
    await page.reload();
    await timeline.getByTestId("decision-card-history").getByText("Older choice").waitFor();
    assert.equal(await stack.count(), 0);
    await directionBadge.getByText("1", { exact: true }).waitFor();
    await page.getByTestId("shell-v2-decide-open").locator(".shell-v2-decide-count").getByText("2", { exact: true }).waitFor();
    await direction.click();
    await panel.getByText(independent.ask, { exact: true }).waitFor();
    assert.equal(await panel.getByText(otherProject.ask, { exact: true }).count(), 0);
    // Only chat and live agent attention remain in this project and the portfolio.
    openLogs.length = 0;
    entries.push(row(decision("Chat-only choice", "Try it", "Hold it"), entries.length));
    await page.reload();
    await page.waitForFunction(() => typeof window.emitRunner === "function");
    await page.evaluate(agents => window.emitRunner({ kind: "roster", agents }), [agent, worker]);
    const decide = page.getByTestId("shell-v2-decide-open");
    await decide.locator(".shell-v2-decide-count").getByText("2", { exact: true }).waitFor();
    await decide.click();
    const sheet = page.getByTestId("shell-v2-decide-sheet");
    await sheet.getByText("2 items in Direction queue", { exact: true }).waitFor({ timeout: 3_000 });
    assert.equal(await sheet.getByText(/No open decisions/).count(), 0);
    await sheet.getByRole("button", { name: "Open Direction queue" }).click();
    await sheet.waitFor({ state: "detached" });
    await panel.getByText("Chat-only choice", { exact: true }).waitFor();
    await panel.getByText("Confirm the follow-up", { exact: true }).waitFor();
    await page.locator("#station-tab-try").click();
    await panel.waitFor({ state: "detached" });
    await decide.click();
    await sheet.getByRole("button", { name: "Open Direction queue" }).click();
    await panel.getByText("Chat-only choice", { exact: true }).waitFor();

    await page.setViewportSize({ width: 320, height: 700 });
    const phoneDecide = page.getByRole("tab", { name: /Decide/ });
    await phoneDecide.click();
    await page.evaluate(agents => window.emitRunner({ kind: "roster", agents }), [agent, worker]);
    await phoneDecide.locator(".shell-v2-decide-count").getByText("2", { exact: true }).waitFor();
    const actions = phone.getByTestId("phone-actions");
    await actions.getByText("2 items in Direction queue", { exact: true }).waitFor();
    assert.equal(await actions.getByText("No open decisions.", { exact: true }).count(), 0);
    await actions.getByRole("button", { name: "Open Direction queue" }).click();
    await phone.getByRole("region", { name: "Direction queue" }).getByText("Chat-only choice", { exact: true }).waitFor();

    await page.setViewportSize({ width: 1920, height: 1080 });
    openLogs.push(independent);
    localAccess = "read-only";
    await page.reload();
    await direction.click();
    await panel.getByText(/available to the owner/).waitFor();
    assert.equal(await panel.getByRole("button").count(), 0);
    assert.equal(await directionBadge.count(), 0);
    assert.equal(await decide.count(), 0);

    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    await page.getByRole("tab", { name: /Direction/ }).click();
    await phone.getByRole("region", { name: "Direction queue" }).getByText(/available to the owner/).waitFor();
    assert.equal(await phone.getByRole("region", { name: "Direction queue" }).getByRole("button").count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));

    await phoneDecide.click();
    await phone.getByText("Decide is available to the owner with editing enabled.").waitFor();
    assert.equal(await phone.getByRole("tabpanel").getByRole("button").count(), 0);
    assert.equal(await phoneDecide.locator(".shell-v2-decide-count").count(), 0);

    localAccess = "bug-tester";
    await page.reload();
    await page.getByTestId("tester-cockpit").waitFor();
    assert.equal(await page.locator("#station-tab-direction, #shell-v2-phone-tab-direction").count(), 0);
  });
});
