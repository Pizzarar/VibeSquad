// @desk A3 e2e (docs/PLAN_DESK_ONE_TAP_APPLY.md): Apply from chat on FIXTURE proposals in a non-hub lane.
// Covers the vs:promise fence, the "Apply prop-xxxx" chip, a vs:decision Apply option, and a stale revision.
// A browserless machine is reported as a SKIP by the harness; a SKIP is not a pass.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const LANE = "studio-scheduler";
const OK = "prop-a3000001"; // fenced + authorized
const CHIP = "prop-a3000002"; // named in prose, chip
const DEC = "prop-a3000003"; // vs:decision Apply option
const MIS = "prop-a3000005"; // fence says another lane; find says LANE
const NEG = "prop-a3000006"; // "Don't apply" option
const STALE = "prop-a3000004"; // revision moves under the owner
const DEC2 = "prop-a3000007"; // second decision's own Apply card
const OTHER = "prop-a3000008"; // second decision: an option naming a chip-only proposal
const CURLY = "prop-a3000009"; // "Don\u2019t apply" with a curly apostrophe
const BOTH = "prop-a300000a"; // rework 4: a vs:decision Apply option AND a vs:promise fence in one message
const NOCARD = "prop-a300000b"; // rework 4: an Apply option for a proposal with no card on the page
const promise = { kind: "deliver", direction: "Ship the fixture", spendingLimit: { maxUnits: 4, maxUsd: 120, maxTokens: 1e6 } };

// The chat fixtures (fake ids prop-a3000001..4) live in demoTimeline behind ?a3fixture.

for (const theme of ["dark", "light"]) {
  test(`A3 chat Apply: fence, chip, decision option and stale revision (${theme})`, async t => {
    const { chromium } = resolvePlaywright({ npx: false });
    const shots = process.env.VS_A3_SCREENSHOTS || join(homedir(), ".cache", "vs-test-tmp", "desk-apply-a3");
    mkdirSync(shots, { recursive: true });
    const finds = [];
    const authorizations = [];
    const state = new Map([
      [OK, { revision: 2, auth: "none", title: "Fixture promise" }],
      [CHIP, { revision: 2, auth: "none", title: "Fixture chip" }],
      [DEC, { revision: 2, auth: "none", title: "Fixture decision" }],
      [MIS, { revision: 2, auth: "none", title: "Fixture mismatch" }],
      [NEG, { revision: 2, auth: "none", title: "Fixture negated" }],
      [STALE, { revision: 2, auth: "none", title: "Fixture stale" }],
      [DEC2, { revision: 2, auth: "none", title: "Fixture second decision" }],
      [OTHER, { revision: 2, auth: "none", title: "Fixture other" }],
      [CURLY, { revision: 2, auth: "none", title: "Fixture curly" }],
      [BOTH, { revision: 2, auth: "none", title: "Fixture fence and decision" }],
      [NOCARD, { revision: 2, auth: "none", title: "Fixture no card" }],
    ]);
    const slow = new Set(); // ids whose next reads answer late, so a remounted card stays in its loading state for a moment
    const item = id => {
      const s = state.get(id);
      return { ok: true, laneId: LANE, authorizationState: s.auth, proposal: {
        id, title: s.title, summary: "Fixture", status: "open", revision: s.revision, promise,
        ...(s.auth === "authorized" ? { buildAuthorization: { revision: s.revision } } : {}) } };
    };
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 150_000, chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        url: baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=demo-lead-vs&a3fixture=1" + (theme === "dark" ? "&focus=needs-you" : ""),
        routes: null,
        routeHandlers: [[/\/(api|__vibesquad)\//, route => {
          const url = new URL(route.request().url());
          const path = url.pathname;
          if (path === "/__vibesquad/health") return route.fulfill({ json: { localAccess: "owner" } });
          if (path === "/__vibesquad/decisions") return route.fulfill({ json: { ok: true, items: [], agentsOk: true } });
          if (path === "/__vibesquad/proposals") return route.fulfill({ json: { ok: true, proposals: [] } });
          if (path === "/__vibesquad/proposals/find") {
            const id = url.searchParams.get("proposalId");
            finds.push({ teamId: url.searchParams.get("teamId"), proposalId: id });
            if (slow.has(id)) return new Promise(r => setTimeout(r, 900)).then(() => route.fulfill({ json: item(id) }));
            return state.has(id) ? route.fulfill({ json: item(id) }) : route.fulfill({ status: 404, json: { ok: false, error: "not found" } });
          }
          if (path === "/__vibesquad/proposals/authorize") {
            const body = route.request().postDataJSON();
            authorizations.push(body);
            const s = state.get(body.proposalId);
            if (body.proposalId === STALE) { // the file moved on while the owner waited
              Object.assign(s, { revision: 3, title: "Fixture stale, rewritten" });
              return route.fulfill({ status: 409, json: { ok: false, error: "stale revision" } });
            }
            if (body.revision !== s.revision) return route.fulfill({ status: 409, json: { ok: false, error: "stale revision" } });
            s.auth = "authorized";
            return route.fulfill({ json: { ok: true } });
          }
          return route.fulfill({ status: 404, json: {} });
        }]],
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: theme },
        initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
        defaultTimeout: 10_000,
      });
      const pageErrors = [];
      page.on("pageerror", e => pageErrors.push(String(e)));
      const card = id => page.locator(`[data-testid="proposal-apply-card"][data-proposal-id="${id}"]`);
      const focusedApply = () => page.evaluate(() => document.activeElement?.closest?.('[data-testid="proposal-apply-card"]')?.getAttribute("data-proposal-id") ?? null);
      const focusedTestId = () => page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null);

      const left = page.getByTestId("boring-pane-left");
      const right = page.getByTestId("boring-pane-right");
      const split = page.getByTestId("boring-split-toggle");
      await card(OK).getByTestId("proposal-apply-btn").waitFor();
      await split.click();
      await page.getByTestId("boring-pp-open-plugins-lead").click();
      await right.getByTestId("tl-promise-block").first().waitFor();
      assert.equal(await card(OK).count(), 1, "two open drawers share one live Apply card");
      await left.locator(card(OK)).getByTestId("proposal-apply-btn").click();
      await right.getByRole("button", { name: `View ${OK}`, exact: true }).first().click();
      assert.equal(await focusedTestId(), "proposal-apply-undo", "the second drawer focuses the owner's Undo");
      await page.keyboard.press("Enter");
      await left.locator(card(OK)).getByTestId("proposal-apply-btn").waitFor();
      assert.equal(authorizations.length, 0);
      await split.click();
      await right.waitFor({ state: "detached" });

      // 1. vs:promise fence renders the A2 card inline, looked up by team + id (never the lane the model typed alone).
      await card(OK).getByTestId("proposal-apply-id").waitFor();
      assert.ok(finds.some(f => f.proposalId === OK && f.teamId === "vibesquad"), `find carries teamId: ${JSON.stringify(finds)}`);
      assert.match(await card(OK).innerText(), new RegExp(`${OK} r2`));
      assert.match(await card(OK).innerText(), new RegExp(`lane ${LANE}`));
      assert.equal(await page.getByTestId("tl-promise-block").count(), 3, "OK + MIS + BOTH fences; the duplicate MIS fence renders no second card");
      await page.getByRole("button", { name: `View ${OK}`, exact: true }).click();
      assert.equal(await focusedApply(), OK, "a repeated fence focuses the original card");
      // Fenced ids get no duplicate chip.
      assert.equal(await page.getByTestId(`tl-proposal-chip-${OK}`).count(), 0);

      // 2. Prose naming a proposal gets chips; nothing is read until one is tapped.
      const chips = page.getByTestId(`tl-proposal-chip-${CHIP}`);
      const chip = chips.first();
      await chip.waitFor();
      assert.equal((await chip.innerText()).trim(), `Apply ${CHIP}`);
      assert.ok(!finds.some(f => f.proposalId === CHIP), "chip is lazy: no read before the tap");
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.screenshot({ path: join(shots, `chat-1280x720-${theme}.png`), animations: "disabled" });
      await page.setViewportSize({ width: 1920, height: 1080 });
      await chip.click();
      await card(CHIP).waitFor();
      assert.equal(await chip.getAttribute("aria-expanded"), "true");
      await card(CHIP).getByTestId("proposal-apply-btn").click();
      await page.getByRole("button", { name: `View ${CHIP}`, exact: true }).click();
      assert.equal(await card(CHIP).count(), 1, "a later mention reveals the existing card");
      assert.equal(await focusedApply(), CHIP, "the later mention focuses its existing Undo");
      await card(CHIP).getByTestId("proposal-apply-undo").click();
      assert.equal(await page.getByTestId("tl-proposal-chip-prop-a300000c").count(), 0, "negated prose gets no chip");
      await page.screenshot({ path: join(shots, `chat-1920x1080-${theme}.png`), animations: "disabled" });

      // 3. A vs:decision "Apply prop-x" option still shows the real Apply card in the transcript's decision-apply-slot;
      // One Decide: the docked pin is a jump row with no inline answer buttons.
      const dc = page.locator('[data-testid="decision-card-pin"]').filter({ hasText: `${DEC} is waiting on you` });
      const slot = page.locator(`[data-testid="decision-apply-slot"][data-proposal-id="${DEC}"]`);
      await dc.waitFor();
      await slot.locator(`[data-testid="proposal-apply-card"][data-proposal-id="${DEC}"]`).waitFor();
      assert.equal(await slot.locator(`[data-testid="proposal-apply-card"][data-proposal-id="${DEC}"]`).count(), 1, "card sits in the decision's Apply slot");
      assert.equal(await page.getByTestId(`tl-proposal-chip-${DEC}`).count(), 0, "no duplicate chip beside the decision card");
      assert.equal(await dc.getByTestId("decision-do").count(), 0, "no inline decision-do outside Decide");
      assert.equal(await dc.getByTestId("decision-more").count(), 0, "no inline decision-more outside Decide");

      // 3b. The real Apply card keeps its spacing, is uncovered, and keeps the accent fill across pointer/focus states.
      const sent = [];
      page.on("request", r => { if (/\/(api|__vibesquad)\/.*send/i.test(r.url())) sent.push(r.url()); });
      await slot.getByTestId("proposal-apply-btn").waitFor();
      assert.equal(await card(DEC).evaluate(el => getComputedStyle(el).marginTop), "8px");
      const realApply = slot.getByTestId("proposal-apply-btn");
      await realApply.scrollIntoViewIfNeeded();
      assert.equal(await realApply.evaluate(el => { const r = el.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return el === hit || el.contains(hit); }), true, "nothing overlaps the real Apply");
      const accentFill = await realApply.evaluate(el => {
        const probe = document.createElement("span");
        probe.style.backgroundColor = "var(--accent)";
        el.append(probe);
        const fill = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return fill;
      });
      const styles = await page.context().newCDPSession(page);
      try {
        await styles.send("DOM.enable");
        await styles.send("CSS.enable");
        const { root } = await styles.send("DOM.getDocument");
        const { nodeId } = await styles.send("DOM.querySelector", {
          nodeId: root.nodeId,
          selector: `[data-proposal-id="${DEC}"] [data-testid="proposal-apply-btn"]`,
        });
        assert.ok(nodeId, "the inline Apply button is available to CDP");
        for (const states of [[], ["hover"], ["hover", "active"], ["focus", "focus-visible"]]) {
          await styles.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: states });
          assert.equal(await realApply.evaluate(el => getComputedStyle(el).backgroundColor), accentFill,
            `Apply keeps the accent fill in ${states.join(" + ") || "rest"}`);
        }
        await styles.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] });
      } finally {
        await styles.detach();
      }
      // 3c. "Not now" hides the Apply slot without sending a chat reply.
      await slot.locator(`[data-testid="proposal-apply-card"][data-proposal-id="${DEC}"]`).getByTestId("proposal-apply-notnow").click();
      await slot.waitFor({ state: "detached" });
      assert.equal(sent.length, 0, `Not now sends nothing: ${sent}`);
      // UX R6 M2: the negated option's id gets no chip.
      assert.equal(await page.getByTestId(`tl-proposal-chip-${NEG}`).count(), 0, "no chip for a negated option");
      // m3: a negated option shows no card.
      assert.equal(await card(NEG).count(), 0, "no Apply card for a negated option");
      // m1: one live card per proposal even with two fences for the same id.
      assert.equal(await card(MIS).count(), 1, "one card per proposal in the chat");
      // Lane mismatch: the fence typed another lane, but authorize uses item.laneId.
      await card(MIS).getByTestId("proposal-apply-btn").click();
      await card(MIS).getByTestId("proposal-apply-revoke").waitFor({ timeout: 20_000 });
      const mis = authorizations.find(a => a.proposalId === MIS);
      assert.equal(mis.lane, LANE, "authorize uses item.laneId, not the fence lane");

      // 4. One tap authorizes after the 8s cancelable window, bound to the reviewed revision, in the NON-hub lane.
      await card(OK).getByTestId("proposal-apply-btn").click();
      await card(OK).getByTestId("proposal-apply-wait").waitFor();
      assert.equal(authorizations.filter(a => a.proposalId === OK).length, 0, "nothing sent inside the undo window");
      await card(OK).getByTestId("proposal-apply-undo").click();
      await page.waitForTimeout(500);
      assert.equal(authorizations.filter(a => a.proposalId === OK).length, 0, "Undo sends nothing");
      await card(OK).getByTestId("proposal-apply-btn").click();
      await card(OK).getByTestId("proposal-apply-revoke").waitFor({ timeout: 20_000 });
      assert.equal(authorizations.filter(a => a.proposalId === OK).length, 1);
      assert.deepEqual({ ...authorizations.find(a => a.proposalId === OK) }, { lane: LANE, team: "vibesquad", proposalId: OK, revision: 2 });
      assert.match(await card(OK).getByTestId("proposal-apply-state").innerText(), /Authorized r2 ✓/);

      // 5. Stale: the revision moved while waiting, so the server refuses and the card shows the diff, no silent apply.
      await page.getByTestId(`tl-proposal-chip-${STALE}`).click();
      await card(STALE).getByTestId("proposal-apply-btn").waitFor();
      await card(STALE).getByTestId("proposal-apply-btn").click();
      await card(STALE).getByTestId("proposal-apply-diff").waitFor({ timeout: 20_000 });
      const diff = await card(STALE).getByTestId("proposal-apply-diff").innerText();
      assert.match(diff, /Changed to r3, review again/);
      assert.match(diff, /Fixture stale/);
      assert.equal(await card(STALE).getByTestId("proposal-apply-btn").count(), 0, "no Apply on the stale revision");
      assert.equal(await card(STALE).getByTestId("proposal-apply-review").count(), 1);
      assert.equal(authorizations.filter(a => a.proposalId === STALE).length, 1);
      assert.equal(state.get(STALE).auth, "none", "stale proposal stays unauthorized");
      await page.screenshot({ path: join(shots, `stale-1920x1080-${theme}.png`), animations: "disabled" });

      // 6. Narrow viewport: cards wrap without horizontal overflow.
      if (theme === "dark") {
        await page.setViewportSize({ width: 320, height: 800 });
        await page.waitForFunction(() => innerWidth === 320 && document.documentElement.clientWidth <= 320);
        await page.screenshot({ path: join(shots, `chat-320x800-${theme}.png`), animations: "disabled" });
        const narrow = await card(DEC2).evaluate(el => ({ card: el.scrollWidth <= el.clientWidth + 1, page: document.documentElement.scrollWidth <= window.innerWidth }));
        assert.deepEqual(narrow, { card: true, page: true }, "decision Apply card does not overflow at 320px");
      }
      // 7. Rework 3. Every tap below must leave the timeline standing: React #300 is caught by TimelineErrorBoundary, so no pageerror fires.
      await page.setViewportSize({ width: 1920, height: 1080 });
      const boundary = page.getByTestId("tl-error-boundary");
      assert.equal(await boundary.count(), 0, "no error boundary before step 7");
      const dc2 = page.locator('[data-testid="decision-card-pin"]').filter({ hasText: "Second fixture choice" });
      const slot2 = page.locator(`[data-testid="decision-apply-slot"][data-proposal-id="${DEC2}"]`);
      await slot2.locator(`[data-testid="proposal-apply-card"][data-proposal-id="${DEC2}"]`).getByTestId("proposal-apply-btn").waitFor();
      assert.equal(await dc2.getByTestId("decision-more").count(), 0, "no inline decision-more on second decision");
      // 7a. M1: a curly "Don\u2019t apply" option gets no card and no chip.
      assert.equal(await card(CURLY).count(), 0, "no Apply card for a curly-negated option");
      assert.equal(await page.getByTestId(`tl-proposal-chip-${CURLY}`).count(), 0, "no chip for a curly-negated option");
      // 7e. Answer-kind pin on phone: truncates to one line, tap expands, second tap folds; no Dismiss button outside Decide.
      const question = "Which fixture colour do you want?";
      const qc = page.locator('[data-testid="decision-card-pin"]').filter({ hasText: question });
      await qc.first().waitFor();
      await page.setViewportSize({ width: 320, height: 844 });
      const summary = qc.first().getByTestId("decision-summary");
      const cut = () => summary.evaluate(el => el.scrollWidth > el.clientWidth);
      await summary.scrollIntoViewIfNeeded();
      assert.equal(await cut(), true, "the question is truncated at rest");
      await summary.click();
      assert.equal(await cut(), false, "a tap shows the whole question");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "the full question does not widen the page");
      await summary.click();
      assert.equal(await cut(), true, "a second tap folds it");
      assert.equal(await qc.first().getByRole("button", { name: "Dismiss", exact: true }).count(), 0, "no Dismiss button outside Decide");
      await page.setViewportSize({ width: 1920, height: 1080 });
      assert.equal(await boundary.count(), 0, "no error boundary after step 7");

      // 8. Rework 4 M1: a vs:decision Apply option and a vs:promise fence for the SAME proposal in one message.
      // The fence holds the only card, so the decision has no slot.
      const both = page.locator('[data-testid="decision-card-pin"]').filter({ hasText: "Fence and decision fixture" });
      await both.waitFor();
      await card(BOTH).getByTestId("proposal-apply-btn").waitFor();
      assert.equal(await card(BOTH).count(), 1, "one live card for the proposal: the fence's");
      assert.equal(await page.locator(`[data-testid="tl-promise-block"] [data-proposal-id="${BOTH}"]`).count(), 1, "the fence block holds it");
      assert.equal(await both.getByTestId("decision-apply-slot").count(), 0, "the decision holds no slot while the fence has the card");
      assert.equal(await page.getByTestId(`tl-proposal-chip-${BOTH}`).count(), 0, "no chip beside the fence card");
      const fenceApply = card(BOTH).getByTestId("proposal-apply-btn");
      await fenceApply.scrollIntoViewIfNeeded();
      assert.equal(await fenceApply.evaluate(el => { const r = el.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return el === hit || el.contains(hit); }), true, "the fence's Apply is on screen and not covered");
      await fenceApply.focus();
      await page.keyboard.press("Enter");
      await card(BOTH).getByTestId("proposal-apply-wait").waitFor();
      await card(BOTH).getByTestId("proposal-apply-undo").click();
      await card(BOTH).getByTestId("proposal-apply-btn").waitFor();
      // 8c. The pinned copy sits in flow with Plan / Tasks and leaves the transcript a readable height.
      const pin = page.locator('[data-testid="decision-card-pin"]').filter({ hasText: "Fence and decision fixture" });
      assert.equal(await pin.count(), 1, "the newest decision is pinned above the chat");
      const cdp = await page.context().newCDPSession(page);
      for (const viewport of [{ width: 1280, height: 720 }, { width: 320, height: 844 }]) {
        await page.setViewportSize(viewport);
        if (viewport.width === 320) {
          await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 47, bottom: 34 } });
        }
        // idea-3238: the pins and the Plan / Tasks line sit in flow, one line each, and leave the transcript a readable height.
        const layout = () => page.evaluate(() => {
          const pinCard = [...document.querySelectorAll('[data-testid="decision-card-pin"]')].find(el => el.getClientRects().length);
          const drawer = pinCard.closest(".drawer");
          const box = selector => drawer.querySelector(selector).getBoundingClientRect();
          const [stack, todo, transcript, composer] = [".decision-sticky-stack", ".tl-pinned-todo", ".timeline", ".composer"].map(box);
          return { transcript: transcript.height, floor: Math.min(240, drawer.clientHeight * 0.4), pin: pinCard.getBoundingClientRect().height, todo: todo.height,
            inFlow: stack.bottom <= todo.top + 1 && todo.bottom <= transcript.top + 1 && transcript.bottom <= composer.top + 1 };
        });
        const size = `${viewport.width}×${viewport.height}`;
        const rest = await layout();
        assert.ok(rest.transcript >= rest.floor - 1, `transcript keeps its floor at ${size}: ${JSON.stringify(rest)}`);
        assert.ok(rest.pin <= 52 && rest.todo <= 32, `pins fold to one line at ${size}: ${JSON.stringify(rest)}`);
        assert.equal(rest.inFlow, true, `nothing overlays the transcript at ${size}: ${JSON.stringify(rest)}`);
      }
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 0, bottom: 0 } });
      await cdp.detach();
      await page.setViewportSize({ width: 1920, height: 1080 });
      // Desk99 M1: an open Plan / Tasks list is capped only beside docked decisions.
      const todoCap = async drawer => {
        const todo = drawer.getByTestId("tl-pinned-todo");
        await todo.click();
        const cap = await todo.locator(".tl-pinned-todo-body").evaluate(el => ({
          docked: !!el.closest(".drawer").querySelector(":scope > .decision-sticky-stack"),
          maxHeight: getComputedStyle(el).maxHeight, overflowY: getComputedStyle(el).overflowY,
        }));
        await todo.click();
        return cap;
      };
      assert.deepEqual(await todoCap(page.locator(".drawer:has(> .decision-sticky-stack)")), { docked: true, maxHeight: "240px", overflowY: "auto" });
      assert.equal(sent.length, 0, `no chat reply sent: ${sent}`);
      assert.equal(authorizations.filter(a => [BOTH, NOCARD].includes(a.proposalId)).length, 0, "Undo authorizes nothing");
      assert.equal(await boundary.count(), 0, "no error boundary after step 8");
      assert.deepEqual(pageErrors, [], `no pageerror: ${pageErrors}`);
      assert.equal(await page.getByTestId("tl-promise-block").count(), 3, "the messages still render");

      // Switch the owner while keeping the second drawer mounted.
      await split.click();
      await page.getByTestId("boring-pp-open-plugins-lead").click();
      await right.getByRole("button", { name: `View ${BOTH}`, exact: true }).first().waitFor();
      await left.locator(card(BOTH)).getByTestId("proposal-apply-btn").waitFor();
      const ownerHeader = await left.getByTestId("boring-agent-header").elementHandle();
      const survivorHeader = await right.getByTestId("boring-agent-header").elementHandle();
      await left.getByTestId("boring-agent-header").click({ position: { x: 10, y: 10 } });
      await page.keyboard.press("Control+k");
      await page.getByTestId("command-palette-input").fill("Audit - token scout");
      await page.getByTestId("command-palette-item").filter({ has: page.getByText("Audit - token scout", { exact: true }) }).click();
      await left.locator('[data-testid="boring-agent-header"][data-agent-id="demo-aud"]').waitFor();
      assert.equal(await ownerHeader.evaluate(el => el.isConnected), false, "the original owner unmounts");
      await right.locator(card(BOTH)).getByTestId("proposal-apply-btn").waitFor();
      assert.equal(await survivorHeader.evaluate(el => el.isConnected), true, "the same drawer receives ownership");
      assert.equal(await card(BOTH).count(), 1, "the surviving drawer takes ownership");
      for (const drawer of [left, right]) {
        assert.deepEqual(await todoCap(drawer), { docked: false, maxHeight: "none", overflowY: "visible" }, "no docked decisions, no cap");
      }

      // One Decide: clicking a decision pin's jump row opens Decide at that ask.
      await split.click();
      await right.waitFor({ state: "detached" });
      await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=demo-lead-vs&a3fixture=1");
      const jumpPin = page.locator('[data-testid="decision-card-pin"]').filter({ hasText: `${DEC} is waiting on you` });
      await jumpPin.waitFor();
      const jumpAskId = await jumpPin.getAttribute("data-ask-id");
      await jumpPin.getByTestId(`decision-jump-${jumpAskId}`).click();
      await page.getByTestId("boring-decision-desk").waitFor();
      await page.locator(`[data-ask-id="${jumpAskId}"][data-targeted="true"]`).waitFor();
    });
  });
}

test("A3 Shell v2: the chat fence keeps one Apply card (the waiting row left the workspace for the one Needs you rail)", async t => {
  const { chromium } = resolvePlaywright({ npx: false });
  const item = { ok: true, laneId: LANE, authorizationState: "none",
    proposal: { id: OK, title: "Fixture promise", status: "open", revision: 2, promise } };
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 45_000, chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
    let releasePending;
    const pending = new Promise(resolve => { releasePending = resolve; });
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=demo-lead-vs&a3fixture=1",
      routes: null,
      routeHandlers: [[/\/(api|__vibesquad)\//, async route => {
        const url = new URL(route.request().url());
        const json = body => route.fulfill({ json: body });
        switch (url.pathname) {
          case "/__vibesquad/health": return json({ localAccess: "owner" });
          case "/__vibesquad/decisions": return json({ ok: true, items: [], agentsOk: true });
          case "/__vibesquad/proposals": return json({ ok: true, proposals: [item.proposal] });
          case "/__vibesquad/proposals/find":
            if (url.searchParams.has("pending")) {
              await pending;
              return json({ ok: true, items: url.searchParams.get("teamId") === "vibesquad" ? [item] : [] });
            }
            if (url.searchParams.get("proposalId") === OK) return json(item);
            break;
        }
        return route.fulfill({ status: 404, json: {} });
      }]],
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      defaultTimeout: 10_000,
    });
    try {
      await page.getByTestId("shell-v2-workspace").waitFor();
      const card = page.locator(`[data-testid="proposal-apply-card"][data-proposal-id="${OK}"]`);
      const apply = card.getByTestId("proposal-apply-btn");
      await apply.waitFor();
      const answered = page.waitForResponse(r => /proposals\/find\?.*pending/.test(r.url()));
      releasePending();
      await answered;
      await page.waitForLoadState("networkidle");
      assert.equal(await card.count(), 1, "one Apply owner for the fence");
      const contextPanel = page.getByTestId("boring-context-panel");
      if (await contextPanel.getAttribute("data-open") === "true") {
        await contextPanel.getByTestId("boring-context-toggle").click();
      }
      await apply.click();
      const undo = card.getByTestId("proposal-apply-undo");
      await undo.waitFor();
      await undo.click();
      await apply.waitFor();
    } finally {
      releasePending();
    }
  });
});
