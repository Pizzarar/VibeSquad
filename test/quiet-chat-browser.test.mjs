// idea-3124, idea-3155, idea-3006: browser check for One Chat quiet chat at 1440x900 and 390x844 (dark & light),
// non-compact agent-bubble geometry & colour across default/classic/Psycho (M1, M2, L1, L3),
// plain backstage toggle wording, M1/L2 prompt honesty & sender dedup & >=12px phone type,
// and M2 short/long compact-rail expand/collapse stability (<= 2px) + follow-output return.
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const SHOTS_DIR = process.env.W24_SHOTS_DIR || "";
const LONG_SENDER = "rn-solid-w24-quiet-chat-implementer-with-a-very-long-agent-name-0123456789";

const agents = [
  { id: "rn-overlord", title: "Overlord", lane: "hub", role: "lead" },
  { id: "rn-feature-lead", title: "Feature Lead", lane: "feature", role: "lead" },
].map(({ id, title, lane, role }) => ({
  id, title, status: "idle", cwd: "/workspace/project", provider: "codex",
  labels: { team: "vibesquad", lane, role },
}));
const teams = [{
  id: "vibesquad",
  name: "Project",
  color: "#4fd6cf",
  paths: ["/workspace/project"],
  lanes: [
    { id: "hub", name: "Hub", hub: true, paths: ["/workspace/project"] },
    { id: "feature", name: "Feature", paths: ["/workspace/project"] },
  ],
}];

const now = Date.now();
const quietEvents = [
  { type: "input", text: "What is the release status?", owner: true },
  { type: "output", text: "Everything is green and ready for review." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
  // Agent turn with tool call + resolved wake reply -> must fold
  { type: "input", text: "Lane status ping from the lane lead", senderId: "rn-feature-lead" },
  { type: "tool", phase: "call", id: "t-agent", name: "Bash", input: { run_in_background: true } },
  { type: "tool", phase: "result", id: "t-agent" },
  { type: "output", text: "Background check started for lane." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
  { type: "status", status: "running" },
  { type: "wake", toolUseIds: ["t-agent"] },
  { type: "output", text: "Resolved agent wake reply (should fold)." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
  // Explicit owner: false prompt without senderId -> must NOT appear as "You"
  { type: "input", text: "External non-owner check-in", owner: false },
  { type: "output", text: "Non-owner reply (should fold)." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
  // Unresolved wake -> MUST stay visible (fail open)
  { type: "status", status: "running" },
  { type: "wake", toolUseIds: ["t-missing-outside-window"] },
  { type: "output", text: "Unresolved wake reply stays visible." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
  // Final owner turn
  { type: "input", text: "Thanks, keep me posted.", owner: true },
  { type: "output", text: "Will do." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
].map((event, seq) => ({ ...event, seq, ts: now - 600_000 + seq * 1000 }));

const featureEvents = [
  { type: "input", text: "What is the release status?", owner: true },
  { type: "output", text: "Everything is green and ready for review." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
  {
    type: "input",
    text: "Lane status ping from the lane lead with a fairly long message body that should wrap nicely across lines in the bubble.",
    senderId: LONG_SENDER,
  },
  { type: "output", text: "Acknowledged the check-in." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
  { type: "input", text: "Short ping", senderId: "Bug67" },
  { type: "output", text: "Agent reply 2." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
  { type: "input", text: "External check-in", owner: false },
  { type: "output", text: "Reply to external." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
  { type: "input", text: "Thanks, keep me posted.", owner: true },
  { type: "output", text: "Will do. This is the newest reply to the owner and it must be readable." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
].map((event, seq) => ({ ...event, seq, ts: now - 600_000 + seq * 1000 }));

const longQuietEvents = (() => {
  const out = [];
  for (let i = 0; i < 6; i++) {
    out.push(
      { type: "input", text: `Owner question ${i}: how is lane ${i}?`, owner: true },
      { type: "output", text: `Owner reply ${i}: lane ${i} is fine and moving along nicely.` },
      { type: "turn_done" },
      { type: "status", status: "idle" },
      { type: "input", text: `Lane status ping ${i} from rn-lane-${i}`, senderId: `rn-lane-${i}` },
      { type: "tool", phase: "call", id: `t-${i}`, name: "Bash", input: { run_in_background: true } },
      { type: "tool", phase: "result", id: `t-${i}` },
      { type: "output", text: `Background check ${i} started.` },
      { type: "turn_done" },
      { type: "status", status: "idle" },
      { type: "status", status: "running" },
      { type: "wake", toolUseIds: [`t-${i}`] },
      { type: "output", text: `Resolved wake reply ${i}.` },
      { type: "turn_done" },
      { type: "status", status: "idle" },
    );
  }
  out.push(
    { type: "input", text: "Final owner question", owner: true },
    { type: "output", text: "Will do." },
    { type: "turn_done" },
    { type: "status", status: "idle" },
  );
  return out.map((event, seq) => ({ ...event, seq, ts: now - 600_000 + seq * 1000 }));
})();

function makeInit(theme, look = "classic") {
  const vibe = look === "psycho" ? "fun" : "boring";
  const skin = look === "classic" ? `localStorage.setItem("vs.skin", "off");` : "";
  const shell = look === "psycho" ? "" : `localStorage.setItem("vs.shell", "v2");`;
  return `
    ${skin}${shell}
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.vibeMigratedNormal", "1");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme": ${JSON.stringify(theme)}, "app.vibe": ${JSON.stringify(vibe)}}));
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
  `;
}

function makeRoutes(entriesByAgent) {
  return [
    ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
    [/\/__vibesquad\/log(?:\?|$)/, (route) => route.fulfill({ json: [] })],
    ["**/__vibesquad/first-run/status", (route) => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
    ["**/__vibesquad/health", (route) => route.fulfill({ json: { ok: true, lanEnabled: false } })],
    ["**/__vibesquad/runner/status", (route) => route.fulfill({ json: { enabled: true } })],
    [/\/runner\/agents\/([^/]+)\/timeline\?/, (route) => {
      const m = /\/runner\/agents\/([^/]+)\/timeline\?/.exec(route.request().url());
      const entries = entriesByAgent[m?.[1]] ?? entriesByAgent.default;
      return route.fulfill({ json: { entries, hasOlder: false } });
    }],
  ];
}

test("One Chat keeps owner & unresolved wake visible, folds agent turns & owner:false traffic, and expands with prompt & stability (1440 & 390, dark & light)", {
  timeout: 180_000 + BROWSER_SLOT_WAIT_MS,
  skip: browserSkipReason({ pw, exe }),
}, async (t) => {
  if (SHOTS_DIR) await mkdir(SHOTS_DIR, { recursive: true });
  const quietEntries = toTimeline(quietEvents);
  const longQuietEntries = toTimeline(longQuietEvents);
  const featureEntries = toTimeline(featureEvents);
  const routes = makeRoutes({
    "rn-overlord": quietEntries,
    "rn-feature-lead": featureEntries,
    default: quietEntries,
  });
  const longRoutes = makeRoutes({
    "rn-overlord": longQuietEntries,
    "rn-feature-lead": featureEntries,
    default: longQuietEntries,
  });

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    for (const [width, height, label] of [[1440, 900, "desktop-1440"], [390, 844, "phone-390"]]) {
      for (const theme of ["dark", "light"]) {
        await t.test(`compact-${label}-${theme}`, async () => {
          const { page } = await openPage({
            url: null,
            contextOptions: { viewport: { width, height }, colorScheme: theme },
            initScript: makeInit(theme, "classic"),
            routeHandlers: routes,
          });

          await page.goto(baseUrl + (width <= 600 ? "/?team=vibesquad" : "/?team=vibesquad&focus=needs-you"));
          const scope = width <= 600
            ? page.getByTestId("phone-cockpit")
            : page.getByRole("region", { name: "Overlord chat" });
          if (width <= 600) {
            await scope.waitFor();
            const chatTab = page.getByRole("tab", { name: /^Chat/ });
            if (await chatTab.count()) await chatTab.first().click();
          }
          await scope.getByText("What is the release status?").waitFor({ timeout: 20_000 });

          // Owner messages visible
          assert.ok(await scope.getByText("Everything is green and ready for review.").isVisible());
          assert.ok(await scope.getByText("Thanks, keep me posted.").isVisible());
          // Unresolved wake reply stays visible
          assert.ok(await scope.getByText("Unresolved wake reply stays visible.").isVisible());
          // Resolved agent wake reply and owner:false reply are folded away
          assert.equal(await scope.getByText("Resolved agent wake reply (should fold).").count(), 0);
          assert.equal(await scope.getByText("Non-owner reply (should fold).").count(), 0);
          // Agent traffic prompts are NOT visible as owner bubbles
          assert.equal(await scope.getByText("Lane status ping from the lane lead").count(), 0);
          assert.equal(await scope.getByText("External non-owner check-in").count(), 0);

          // L2: plain words, no gear glyph in accessible name
          const toggle = scope.locator(".tl-backstage-toggle").first();
          assert.ok(await toggle.count() >= 1, "agent-update toggle must appear");
          const collapsedText = (await toggle.textContent()) ?? "";
          const collapsedLabel = await toggle.getAttribute("aria-label") ?? collapsedText;
          assert.match(collapsedText, /^\d+ agent updates?.*· Show$/);
          assert.doesNotMatch(collapsedText, /⚙|backstage/i);
          assert.doesNotMatch(collapsedLabel, /⚙|backstage/i);
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no horizontal overflow");

          if (SHOTS_DIR) await page.screenshot({ path: join(SHOTS_DIR, `${label}-${theme}.png`), fullPage: false });

          // L3 / M1 / M2 (desktop compact rail): expand & collapse preserve toggle position (<= 2px),
          // no "No prompt in loaded chat", no duplicate consecutive sender, jump-to-latest returns to gap <= 2px.
          if (width >= 1000) {
            const snap = () => toggle.evaluate((el) => {
              const scroller = el.closest(".timeline");
              const prompts = Array.from(document.querySelectorAll('[data-testid="tl-backstage-prompt"]'));
              const senders = prompts.flatMap((p) => Array.from(p.querySelectorAll(".tl-agent-sender")).map((s) => s.textContent));
              return {
                expanded: el.getAttribute("aria-expanded"),
                text: el.textContent ?? "",
                top: el.getBoundingClientRect().top - (scroller?.getBoundingClientRect().top ?? 0),
                scrollHeight: scroller?.scrollHeight ?? 0,
                scrollTop: scroller?.scrollTop ?? 0,
                clientHeight: scroller?.clientHeight ?? 0,
                senders,
              };
            });
            const beforeInfo = await snap();
            await toggle.click();
            await page.waitForTimeout(150);
            const afterInfo = await snap();
            assert.equal(afterInfo.expanded, "true");
            assert.match(afterInfo.text, /· Hide$/);
            const expandedText = await scope.innerText();
            assert.match(expandedText, /rn-feature-lead/);
            assert.match(expandedText, /Lane status ping from the lane lead/);
            assert.match(expandedText, /External non-owner check-in/);
            assert.doesNotMatch(expandedText, /No prompt in loaded chat/i, "M1: wake reply must never print 'No prompt in loaded chat'");
            assert.deepEqual(afterInfo.senders, ["rn-feature-lead", "server"], "L2: consecutive same sender must not repeat");
            const jumpVisible = afterInfo.scrollHeight - afterInfo.scrollTop - afterInfo.clientHeight > 60;
            if (jumpVisible) {
              const jump = scope.getByTestId("tl-jump-bottom");
              assert.ok(await jump.isVisible(), "jump-to-latest control must be visible when newest reply is pushed out of view");
            }
            const delta = Math.abs(afterInfo.top - beforeInfo.top);
            assert.ok(
              delta <= 2,
              `M2: toggle jumped on expand by ${delta}px (before=${JSON.stringify(beforeInfo)}, after=${JSON.stringify(afterInfo)})`,
            );
            if (SHOTS_DIR) await page.screenshot({ path: join(SHOTS_DIR, `compact-expanded-${label}-${theme}.png`), fullPage: false });

            // Collapse and assert toggle stays within 2px too
            await toggle.click();
            await page.waitForTimeout(150);
            const collapsedAgain = await snap();
            const collapseDelta = Math.abs(collapsedAgain.top - afterInfo.top);
            assert.ok(
              collapseDelta <= 2,
              `M2: toggle jumped on collapse by ${collapseDelta}px (after=${JSON.stringify(afterInfo)}, collapsedAgain=${JSON.stringify(collapsedAgain)})`,
            );
          }
          await page.close?.();
        });

        await t.test(`compact-default-short-and-long-${label}-${theme}`, async () => {
          for (const [chatKind, rts] of [["short", routes], ["long", longRoutes]]) {
            const { page } = await openPage({
              url: null,
              contextOptions: { viewport: { width, height }, colorScheme: theme, hasTouch: width <= 600 },
              initScript: makeInit(theme, "default"),
              routeHandlers: rts,
            });
            await page.goto(baseUrl + (width <= 600 ? "/?team=vibesquad" : "/?team=vibesquad&focus=needs-you"));
            const scope = width <= 600
              ? page.getByTestId("phone-cockpit")
              : page.getByRole("region", { name: "Overlord chat" });
            if (width <= 600) {
              await scope.waitFor();
              const chatTab = page.getByRole("tab", { name: /^Chat/ });
              if (await chatTab.count()) await chatTab.first().click();
            }
            const toggle = scope.locator(".tl-backstage-toggle").last();
            await toggle.waitFor({ timeout: 20_000 });
            await page.waitForTimeout(200);

            const snap = () => toggle.evaluate((el) => {
              const scroller = el.closest(".timeline");
              const prompts = Array.from(document.querySelectorAll('[data-testid="tl-backstage-prompt"]'));
              const senders = prompts.flatMap((p) => Array.from(p.querySelectorAll(".tl-agent-sender")).map((s) => s.textContent));
              const promptFonts = prompts.map((p) => parseFloat(getComputedStyle(p).fontSize));
              const senderFonts = prompts.flatMap((p) => Array.from(p.querySelectorAll(".tl-agent-sender")).map((s) => parseFloat(getComputedStyle(s).fontSize)));
              return {
                top: el.getBoundingClientRect().top - (scroller?.getBoundingClientRect().top ?? 0),
                scrollTop: scroller?.scrollTop ?? 0,
                scrollHeight: scroller?.scrollHeight ?? 0,
                clientHeight: scroller?.clientHeight ?? 0,
                hasFalsePrompt: document.body.innerText.includes("No prompt in loaded chat"),
                senders,
                promptFonts,
                senderFonts,
              };
            });

            const before = await snap();
            if (chatKind === "short") {
              // Short chat still rests at the bottom before anything is toggled.
              assert.ok(
                before.scrollHeight - before.scrollTop - before.clientHeight <= 2,
                `short chat should rest at bottom before toggle (${label}-${theme})`,
              );
            }
            if (width <= 600) await toggle.tap(); else await toggle.click();
            await page.waitForTimeout(200);
            const expanded = await snap();
            assert.equal(expanded.hasFalsePrompt, false, `M1: false prompt text shown (${chatKind}-${label}-${theme})`);
            for (let i = 1; i < expanded.senders.length; i++) {
              assert.notEqual(
                expanded.senders[i],
                expanded.senders[i - 1],
                `L2: duplicate consecutive sender ${expanded.senders[i]} (${chatKind}-${label}-${theme})`,
              );
            }
            if (width <= 600) {
              for (const fs of [...expanded.promptFonts, ...expanded.senderFonts]) {
                assert.ok(fs >= 12, `L2: phone fold prompt font ${fs}px < 12px (${chatKind}-${label}-${theme})`);
              }
            }
            const expandDelta = Math.abs(expanded.top - before.top);
            assert.ok(
              expandDelta <= 2,
              `M2: toggle moved ${expandDelta}px on expand (${chatKind}-${label}-${theme}, before=${before.top}, after=${expanded.top})`,
            );
            const gapAfterExpand = expanded.scrollHeight - expanded.scrollTop - expanded.clientHeight;
            if (gapAfterExpand > 60) {
              const jump = scope.getByTestId("tl-jump-bottom");
              assert.ok(await jump.isVisible(), `Follow output must appear when newest reply leaves view (${chatKind}-${label}-${theme})`);
            }

            // Collapse back and check <= 2px
            if (width <= 600) await toggle.tap(); else await toggle.click();
            await page.waitForTimeout(200);
            const collapsed = await snap();
            const collapseDelta = Math.abs(collapsed.top - expanded.top);
            assert.ok(
              collapseDelta <= 2,
              `M2: toggle moved ${collapseDelta}px on collapse (${chatKind}-${label}-${theme}, expanded=${expanded.top}, collapsed=${collapsed.top})`,
            );

            // Re-expand and verify clicking Follow output jumps to the bottom (gap <= 2px)
            if (gapAfterExpand > 60) {
              if (width <= 600) await toggle.tap(); else await toggle.click();
              await page.waitForTimeout(200);
              const jump = scope.getByTestId("tl-jump-bottom");
              assert.ok(await jump.isVisible());
              await jump.click();
              await page.waitForTimeout(150);
              const jumpedGap = await toggle.evaluate((el) => {
                const sc = el.closest(".timeline");
                return (sc?.scrollHeight ?? 0) - (sc?.scrollTop ?? 0) - (sc?.clientHeight ?? 0);
              });
              assert.ok(jumpedGap <= 2, `Follow output must return to bottom (gap=${jumpedGap}px, ${chatKind}-${label}-${theme})`);
            }
            await page.close?.();
          }
        });

        await t.test(`non-compact-${label}-${theme}`, async () => {
          const { page } = await openPage({
            url: null,
            contextOptions: { viewport: { width, height }, colorScheme: theme },
            initScript: makeInit(theme, "classic"),
            routeHandlers: routes,
          });

          await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
          const firstAgent = page.locator(".tl-user.tl-user-agent").first();
          await firstAgent.waitFor({ timeout: 20_000 });
          await page.waitForTimeout(300);

          // Scroll long-sender agent bubble into view for inspection & screenshot
          await firstAgent.evaluate((el) => el.scrollIntoView({ block: "center" }));
          await page.waitForTimeout(150);

          const metrics = await page.evaluate((longSender) => {
            const agent = document.querySelector(".tl-user.tl-user-agent");
            const tl = agent?.closest(".timeline");
            const owner = tl?.querySelector(".tl-user:not(.tl-user-agent)");
            const assistant = tl?.querySelector(".tl-assistant");
            if (!tl || !owner || !agent) return null;
            const tlRect = tl.getBoundingClientRect();
            const oRect = owner.getBoundingClientRect();
            const aRect = agent.getBoundingClientRect();
            const asRect = assistant?.getBoundingClientRect();
            const oCS = getComputedStyle(owner);
            const aCS = getComputedStyle(agent);
            const sender = agent.querySelector('[data-testid="tl-agent-sender"]');
            const sRect = sender?.getBoundingClientRect();
            const sCS = sender ? getComputedStyle(sender) : null;
            // First text node inside agent bubble (body text)
            let bodyTop = null;
            const walker = document.createTreeWalker(agent, NodeFilter.SHOW_TEXT);
            let node;
            while ((node = walker.nextNode())) {
              if (!node.textContent?.trim()) continue;
              if (sender?.contains(node)) continue;
              if (node.parentElement?.closest(".tl-stamp, .tl-msg-head, .tl-agent-head")) continue;
              const range = document.createRange();
              range.selectNodeContents(node);
              bodyTop = range.getBoundingClientRect().top;
              break;
            }
            const stamp = agent.querySelector(".tl-msg-head .tl-stamp");
            const stRect = stamp?.getBoundingClientRect();
            const stCS = stamp ? getComputedStyle(stamp) : null;
            return {
              scrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
              tlLeft: tlRect.left,
              tlRight: tlRect.right,
              owner: {
                left: oRect.left,
                right: oRect.right,
                width: oRect.width,
                alignSelf: oCS.alignSelf,
                marginLeft: oCS.marginLeft,
                borderLeftColor: oCS.borderLeftColor,
                backgroundColor: oCS.backgroundColor,
              },
              agent: {
                left: aRect.left,
                right: aRect.right,
                width: aRect.width,
                alignSelf: aCS.alignSelf,
                marginLeft: aCS.marginLeft,
                borderLeftWidth: parseFloat(aCS.borderLeftWidth),
                borderLeftColor: aCS.borderLeftColor,
                backgroundColor: aCS.backgroundColor,
              },
              assistantLeft: asRect?.left ?? null,
              sender: sender && sRect && sCS ? {
                text: sender.textContent,
                title: sender.getAttribute("title"),
                ariaLabel: sender.getAttribute("aria-label"),
                matchesLong: sender.textContent === longSender,
                bottom: sRect.bottom,
                height: sRect.height,
                whiteSpace: sCS.whiteSpace,
                textOverflow: sCS.textOverflow,
                fontSize: parseFloat(sCS.fontSize),
              } : null,
              bodyTop,
              stamp: stamp && stRect && stCS ? {
                height: stRect.height,
                whiteSpace: stCS.whiteSpace,
              } : null,
            };
          }, LONG_SENDER);

          assert.ok(metrics, "both owner and agent bubbles must be rendered");
          assert.ok(metrics.scrollWidth <= metrics.innerWidth, `horizontal overflow: ${metrics.scrollWidth} > ${metrics.innerWidth}`);

          // M1: agent bubble sits on the left, owner bubble on the right (position cue, not colour alone)
          if (width >= 1000) {
            assert.ok(
              metrics.agent.left < metrics.owner.left - 40 && metrics.agent.right < metrics.owner.right - 40,
              `desktop agent bubble must sit left of owner bubble (agent=[${metrics.agent.left},${metrics.agent.right}], owner=[${metrics.owner.left},${metrics.owner.right}], marginLeft=${metrics.agent.marginLeft})`,
            );
            if (metrics.assistantLeft !== null) {
              assert.ok(
                Math.abs(metrics.agent.left - metrics.assistantLeft) <= 8,
                `desktop agent bubble must align with assistant left edge (agent.left=${metrics.agent.left}, assistant.left=${metrics.assistantLeft})`,
              );
            }
          } else {
            assert.ok(
              metrics.agent.left <= metrics.owner.left && metrics.agent.right < metrics.owner.right - 16,
              `phone agent bubble must sit narrower on the left edge than owner (agent=[${metrics.agent.left},${metrics.agent.right}], owner=[${metrics.owner.left},${metrics.owner.right}], alignSelf=${metrics.agent.alignSelf})`,
            );
          }

          // M2: agent bubble has a visible neutral left rail, NOT the owner's purple rail
          const ownerPurple = theme === "dark" ? "rgb(155, 114, 232)" : "rgb(109, 75, 201)";
          assert.ok(metrics.agent.borderLeftWidth >= 1, `agent bubble must have a visible left rail (borderLeftWidth=${metrics.agent.borderLeftWidth})`);
          assert.notEqual(
            metrics.agent.borderLeftColor,
            ownerPurple,
            `agent bubble kept owner purple rail ${ownerPurple} (${label}-${theme})`,
          );
          assert.notEqual(
            metrics.agent.borderLeftColor,
            metrics.owner.borderLeftColor,
            `agent borderLeftColor must differ from owner (${metrics.agent.borderLeftColor})`,
          );

          // Sender label rendered BEFORE body text
          assert.ok(metrics.sender, "sender label must be present");
          assert.ok(metrics.bodyTop !== null, "body text must be present");
          assert.ok(
            metrics.sender.bottom <= metrics.bodyTop + 2,
            `sender label must sit above message text (sender.bottom=${metrics.sender.bottom}, bodyTop=${metrics.bodyTop})`,
          );

          // L1: long sender stays on 1 line with ellipsis, full name in title & aria-label, stamp on 1 line
          assert.equal(metrics.sender.matchesLong, true);
          assert.equal(metrics.sender.title, LONG_SENDER);
          assert.equal(metrics.sender.ariaLabel, LONG_SENDER);
          assert.equal(metrics.sender.whiteSpace, "nowrap");
          assert.equal(metrics.sender.textOverflow, "ellipsis");
          assert.ok(
            metrics.sender.height <= Math.max(22, metrics.sender.fontSize * 1.8),
            `sender wrapped across lines (height=${metrics.sender.height}px)`,
          );
          if (metrics.stamp) {
            assert.equal(metrics.stamp.whiteSpace, "nowrap");
            assert.ok(metrics.stamp.height <= 22, `timestamp wrapped across lines (height=${metrics.stamp.height}px)`);
          }

          if (SHOTS_DIR) await page.screenshot({ path: join(SHOTS_DIR, `feature-${label}-${theme}.png`), fullPage: false });
          await page.close?.();
        });
      }
    }

    // L3: Psycho (app.vibe=fun) agent bubble rail colour differs from owner's (desktop 1440, dark & light)
    for (const theme of ["dark", "light"]) {
      await t.test(`non-compact-psycho-desktop-1440-${theme}`, async () => {
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: theme },
          initScript: makeInit(theme, "psycho"),
          routeHandlers: routes,
        });
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
        const firstAgent = page.locator(".tl-user.tl-user-agent").first();
        await firstAgent.waitFor({ timeout: 20_000 });
        await firstAgent.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await page.waitForTimeout(150);
        const colors = await page.evaluate(() => {
          const agent = document.querySelector(".tl-user.tl-user-agent");
          const tl = agent?.closest(".timeline");
          const owner = tl?.querySelector(".tl-user:not(.tl-user-agent)");
          if (!agent || !owner) return null;
          return {
            agentBorder: getComputedStyle(agent).borderLeftColor,
            agentBorderWidth: parseFloat(getComputedStyle(agent).borderLeftWidth),
            ownerBorder: getComputedStyle(owner).borderLeftColor,
          };
        });
        assert.ok(colors, "Psycho desktop must render both agent and owner bubbles");
        assert.ok(colors.agentBorderWidth >= 1, "Psycho agent bubble must have a visible left rail");
        assert.notEqual(
          colors.agentBorder,
          colors.ownerBorder,
          `Psycho agent rail ${colors.agentBorder} must differ from owner rail ${colors.ownerBorder} (${theme})`,
        );
        if (SHOTS_DIR) await page.screenshot({ path: join(SHOTS_DIR, `feature-psycho-desktop-1440-${theme}.png`), fullPage: false });
        await page.close?.();
      });
    }

    // Short-chat backstage resting position: open+reply+close, open+grow-past-view, open+close+open, resize while open (1440 & 390)
    for (const [width, height, label] of [[1440, 900, "desktop-1440"], [390, 844, "phone-390"]]) {
      await t.test(`short-chat-anchor-lifecycle-${label}`, async () => {
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width, height }, colorScheme: "dark", hasTouch: width <= 600 },
          initScript: makeInit("dark", "default"),
          routeHandlers: routes,
        });
        await page.goto(baseUrl + (width <= 600 ? "/?team=vibesquad" : "/?team=vibesquad&focus=needs-you"));
        const scope = width <= 600
          ? page.getByTestId("phone-cockpit")
          : page.getByRole("region", { name: "Overlord chat" });
        if (width <= 600) {
          await scope.waitFor();
          const chatTab = page.getByRole("tab", { name: /^Chat/ });
          if (await chatTab.count()) await chatTab.first().click();
        }
        const toggle = scope.locator(".tl-backstage-toggle").last();
        await toggle.waitFor({ timeout: 20_000 });
        await page.waitForTimeout(200);

        const snap = () => toggle.evaluate((el) => {
          const sc = el.closest(".timeline");
          return {
            top: el.getBoundingClientRect().top - (sc?.getBoundingClientRect().top ?? 0),
            bottom: el.getBoundingClientRect().bottom - (sc?.getBoundingClientRect().top ?? 0),
            scrollTop: sc?.scrollTop ?? 0,
            scrollHeight: sc?.scrollHeight ?? 0,
            clientHeight: sc?.clientHeight ?? 0,
            anchored: sc?.dataset.backstageAnchored ?? "",
            inlineJustify: sc?.style.justifyContent ?? "",
            inlinePadTop: sc?.style.paddingTop ?? "",
            gap: (sc?.scrollHeight ?? 0) - (sc?.scrollTop ?? 0) - (sc?.clientHeight ?? 0),
            expanded: el.getAttribute("aria-expanded"),
          };
        });
        const emitOwnerReply = async (seqStart, text) => {
          const ts = new Date().toISOString();
          await page.evaluate(({ seqStart, text, ts }) => {
            window.emitRunner({
              kind: "timeline",
              agentId: "rn-overlord",
              event: { type: "output", text, seq: seqStart, ts: Date.now() },
            });
            window.emitRunner({
              kind: "timeline",
              agentId: "rn-overlord",
              event: { type: "turn_done", seq: seqStart + 1, ts: Date.now() },
            });
          }, { seqStart, text, ts });
          await page.waitForTimeout(150);
        };
        const tapToggle = async () => {
          if (width <= 600) await toggle.tap(); else await toggle.click();
          await page.waitForTimeout(200);
        };

        // 1. Open, close, open again: no stale styles carried across openings, <= 2px movement
        const init = await snap();
        assert.ok(init.gap <= 2, `initial short chat must rest at bottom (${label}, gap=${init.gap})`);
        await tapToggle();
        const open1 = await snap();
        assert.equal(open1.expanded, "true");
        assert.ok(Math.abs(open1.top - init.top) <= 2, `open1 moved toggle (${label}: ${init.top} -> ${open1.top})`);
        await tapToggle();
        const closed1 = await snap();
        assert.equal(closed1.expanded, "false");
        assert.equal(closed1.anchored, "", `anchor must clear on close (${label})`);
        assert.equal(closed1.inlineJustify, "", `inline justify-content must clear on close (${label})`);
        assert.equal(closed1.inlinePadTop, "", `inline padding-top must clear on close (${label})`);
        assert.ok(Math.abs(closed1.top - init.top) <= 2, `close1 moved toggle (${label}: ${init.top} -> ${closed1.top})`);
        assert.ok(closed1.gap <= 2, `chat must rest at bottom after close1 (${label}, gap=${closed1.gap})`);
        await tapToggle();
        const open2 = await snap();
        assert.equal(open2.expanded, "true");
        assert.ok(Math.abs(open2.top - init.top) <= 2, `open2 moved toggle (${label}: ${init.top} -> ${open2.top})`);
        assert.equal(open2.inlinePadTop, open1.inlinePadTop, `open2 must not carry stale padding (${label}: ${open1.inlinePadTop} vs ${open2.inlinePadTop})`);

        // 2. While open, receive a new reply -> view must not jump; then close -> rests at bottom with no gap
        const beforeReply = await snap();
        await emitOwnerReply(200, "Fresh reply while the agent run is open.");
        const afterReplyOpen = await snap();
        assert.ok(
          Math.abs(afterReplyOpen.top - beforeReply.top) <= 2,
          `streaming reply moved toggle while open (${label}: ${beforeReply.top} -> ${afterReplyOpen.top})`,
        );
        await tapToggle();
        const closedAfterReply = await snap();
        assert.equal(closedAfterReply.expanded, "false");
        assert.equal(closedAfterReply.anchored, "", `anchor must clear on close after reply (${label})`);
        assert.equal(closedAfterReply.inlineJustify, "", `inline justify-content must clear on close after reply (${label})`);
        assert.equal(closedAfterReply.inlinePadTop, "", `inline padding-top must clear on close after reply (${label})`);
        assert.ok(closedAfterReply.gap <= 2, `chat must rest at bottom after close+reply (${label}, gap=${closedAfterReply.gap})`);

        // 3. Resize while open (shorter then taller) -> toggle stays within viewport and clears on close
        await tapToggle();
        const beforeResize = await snap();
        assert.equal(beforeResize.expanded, "true");
        await page.setViewportSize({ width, height: width <= 600 ? 520 : 480 });
        await page.waitForTimeout(200);
        const shorter = await snap();
        assert.ok(shorter.bottom <= shorter.clientHeight + 2, `toggle clipped below shorter viewport (${label}: bottom=${shorter.bottom}, clientHeight=${shorter.clientHeight})`);
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(200);
        await tapToggle();
        const closedAfterResize = await snap();
        assert.equal(closedAfterResize.anchored, "", `anchor must clear on close after resize (${label})`);
        assert.equal(closedAfterResize.inlinePadTop, "", `inline padding-top must clear on close after resize (${label})`);
        assert.ok(closedAfterResize.gap <= 2, `chat must rest at bottom after resize+close (${label}, gap=${closedAfterResize.gap})`);

        // 4. Open, then grow past the view -> scrolling past added padding releases dead top padding
        await tapToggle();
        const openBeforeGrow = await snap();
        for (let k = 0; k < 10; k++) {
          await emitOwnerReply(220 + k * 2, `Growth line ${k}: enough text to outgrow the chat viewport cleanly and force scrolling.`);
        }
        const afterGrow = await snap();
        assert.ok(
          Math.abs(afterGrow.top - openBeforeGrow.top) <= 2,
          `growing replies moved toggle while open (${label}: ${openBeforeGrow.top} -> ${afterGrow.top})`,
        );
        await toggle.evaluate((el) => {
          const sc = el.closest(".timeline");
          if (sc) sc.scrollTop = sc.scrollHeight;
        });
        await page.waitForTimeout(200);
        const afterScrollPast = await snap();
        assert.equal(afterScrollPast.anchored, "", `scrolling past outgrown content must clear anchor (${label})`);
        assert.equal(afterScrollPast.inlinePadTop, "", `scrolling past outgrown content must clear padding-top (${label})`);
        assert.equal(afterScrollPast.inlineJustify, "", `scrolling past outgrown content must clear justify-content (${label})`);
        await page.close?.();
      });
    }
  });
});
