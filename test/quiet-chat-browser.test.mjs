// idea-3124, idea-3155, idea-3006: browser check for One Chat quiet chat at 1440x900 and 390x844 (dark & light),
// non-compact agent-bubble geometry & colour (M1, M2, L1), plain backstage toggle wording (L2),
// and compact-rail expand stability + prompt display + follow-output control (L3).
// Viewport-size screenshots saved under the w24-quiet-chat/r2 scratch dir.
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
const SHOTS_DIR = "/home/brimblebean/.vibesquad/scratch/VibeSquad/w24-quiet-chat/r2";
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
  lanes: [
    { id: "hub", name: "Hub", hub: true },
    { id: "feature", name: "Feature" },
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

function makeInit(theme) {
  return `
    localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme": ${JSON.stringify(theme)}}));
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
  await mkdir(SHOTS_DIR, { recursive: true });
  const quietEntries = toTimeline(quietEvents);
  const featureEntries = toTimeline(featureEvents);
  const routes = makeRoutes({
    "rn-overlord": quietEntries,
    "rn-feature-lead": featureEntries,
    default: quietEntries,
  });

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    for (const [width, height, label] of [[1440, 900, "desktop-1440"], [390, 844, "phone-390"]]) {
      for (const theme of ["dark", "light"]) {
        await t.test(`compact-${label}-${theme}`, async () => {
          const { page } = await openPage({
            url: null,
            contextOptions: { viewport: { width, height }, colorScheme: theme },
            initScript: makeInit(theme),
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

          await page.screenshot({ path: join(SHOTS_DIR, `${label}-${theme}.png`), fullPage: false });

          // L3 (desktop compact rail): expand preserves toggle position, shows sender/prompt, reveals jump-to-latest if newest pushed out
          if (width >= 1000) {
            const beforeInfo = await toggle.evaluate((el) => {
              const scroller = el.closest(".timeline");
              return {
                top: el.getBoundingClientRect().top - (scroller?.getBoundingClientRect().top ?? 0),
                scrollTop: scroller?.scrollTop ?? 0,
                scrollHeight: scroller?.scrollHeight ?? 0,
                clientHeight: scroller?.clientHeight ?? 0,
              };
            });
            await toggle.click();
            await page.waitForTimeout(150);
            const afterInfo = await toggle.evaluate((el) => {
              const scroller = el.closest(".timeline");
              return {
                expanded: el.getAttribute("aria-expanded"),
                text: el.textContent ?? "",
                top: el.getBoundingClientRect().top - (scroller?.getBoundingClientRect().top ?? 0),
                scrollHeight: scroller?.scrollHeight ?? 0,
                scrollTop: scroller?.scrollTop ?? 0,
                clientHeight: scroller?.clientHeight ?? 0,
              };
            });
            assert.equal(afterInfo.expanded, "true");
            assert.match(afterInfo.text, /· Hide$/);
            const expandedText = await scope.innerText();
            assert.match(expandedText, /rn-feature-lead/);
            assert.match(expandedText, /Lane status ping from the lane lead/);
            assert.match(expandedText, /External non-owner check-in/);
            const jumpVisible = afterInfo.scrollHeight - afterInfo.scrollTop - afterInfo.clientHeight > 60;
            if (jumpVisible) {
              const jump = scope.getByTestId("tl-jump-bottom");
              assert.ok(await jump.isVisible(), "jump-to-latest control must be visible when newest reply is pushed out of view");
            }
            // If scrolled down (room to anchor) the toggle stays pinned within 4px; if already at scrollTop=0
            // the toggle can only rise by the newly appearing jump-to-latest / overflow clamp.
            const delta = Math.abs(afterInfo.top - beforeInfo.top);
            assert.ok(
              afterInfo.scrollTop > 0 ? delta <= 4 : delta <= 40,
              `toggle jumped unexpectedly (before=${JSON.stringify(beforeInfo)}, after=${JSON.stringify(afterInfo)})`,
            );
            await page.screenshot({ path: join(SHOTS_DIR, `compact-expanded-${label}-${theme}.png`), fullPage: false });
          }
          await page.close?.();
        });

        await t.test(`non-compact-${label}-${theme}`, async () => {
          const { page } = await openPage({
            url: null,
            contextOptions: { viewport: { width, height }, colorScheme: theme },
            initScript: makeInit(theme),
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

          await page.screenshot({ path: join(SHOTS_DIR, `feature-${label}-${theme}.png`), fullPage: false });
          await page.close?.();
        });
      }
    }
  });
});
