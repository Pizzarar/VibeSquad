// D1 + D1c (safe subset; D1b desktop palette change deferred to idea-4614):
// One Chat ask strip with owner-only revision-bound controls, preserved desktop CommandPalette
// Decide navigation, and narrow phone OPEN_DECIDE_EVENT -> phone chat routing.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { handleDecisionsAnswer } from "../server/decisions.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const shotDir = process.env.VS_TEST_D1_SHOT_DIR || "";

const overlord = {
  id: "rn-overlord",
  title: "Overlord",
  status: "idle",
  provider: "codex",
  model: "gpt-5.4",
  cwd: "/workspace/project",
  labels: { team: "vibesquad", lane: "hub", role: "lead" },
};
const teams = [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "hub", name: "Hub", hub: true }] }];
const entries = [
  { item: { type: "assistant_message", text: "Wave 4G is green and ready to push when you approve." }, timestamp: new Date(1700000001000).toISOString(), seqStart: 1 },
];

const MASTER_PUSH_ASK = {
  id: "ny-master-push-rev2",
  source: "log",
  squad: "vibesquad",
  squadName: "VibeSquad",
  lane: "hub",
  askerId: "rn-overlord",
  asker: { id: "rn-overlord", title: "Overlord", live: true },
  ask: "Push Wave 4G to origin/master?",
  slot: "master-push",
  slotUpdate: { previousText: "Push Wave 4F to origin/master?", count: 2 },
  decides: "Pushes verified commits 5b0ee85e..9c55a73f to origin/master.",
  lean: "Push Wave 4G to master",
  alts: ["Hold push"],
  kind: "yesno",
  structured: true,
  buttonOnly: true,
  ts: Date.now() - 60_000,
  ageMs: 60_000,
};

const REPLY_ASK = {
  id: "ny-scope-reply-1",
  source: "log",
  squad: "vibesquad",
  squadName: "VibeSquad",
  lane: "desk",
  askerId: "rn-overlord",
  asker: { id: "rn-overlord", title: "Overlord", live: true },
  ask: "What debounce should the search box use?",
  decides: "Sets the typing debounce in ms.",
  lean: "250ms",
  alts: ["150ms", "400ms"],
  kind: "answer",
  structured: true,
  ts: Date.now() - 120_000,
  ageMs: 120_000,
};

const OLDER_ASK = {
  id: "ny-older-ask-1",
  source: "log",
  squad: "vibesquad",
  squadName: "VibeSquad",
  lane: "desk",
  askerId: "rn-overlord",
  asker: { id: "rn-overlord", title: "Overlord", live: true },
  ask: "Older ask excluded from One Chat strip",
  decides: "Must route to Decide instead of One Chat.",
  lean: "Keep",
  alts: ["Drop"],
  kind: "yesno",
  structured: true,
  older: true,
  ts: Date.now() - 86_400_000,
  ageMs: 86_400_000,
};

const CHAT_OFFER_ENTRY = {
  item: {
    type: "assistant_message",
    text: "```vs:decision\nsummary: Keep legacy chat-offer routing in Decide\ndecides: Verifies DecisionCard jump opens Decide\ndo: Keep in Decide\nalt: Hold\n```",
  },
  timestamp: new Date(1700000002000).toISOString(),
  seqStart: 2,
};

async function openDesk(openPage, baseUrl, {
  viewport = { width: 1440, height: 900 },
  skin = "final-mock",
  localAccess = "owner",
  asksFold = "1",
  initialDecisions = [MASTER_PUSH_ASK, REPLY_ASK],
  timelineEntries = entries,
  answerDelayMs = 0,
  url = "/?team=vibesquad&focus=1",
} = {}) {
  let decisions = initialDecisions.map(d => ({ ...d }));
  const answerPosts = [];
  const { page } = await openPage({
    contextOptions: { viewport },
    initScript: `
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.shell", "v2");
      localStorage.setItem("vs.skin", ${JSON.stringify(skin)});
      localStorage.setItem("vs.firstRunDone", "1");
      localStorage.setItem("vs.onechat.fold.asks", ${JSON.stringify(asksFold)});
      window.EventSource = class {
        constructor() {
          setTimeout(() => {
            this.onopen();
            this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify([overlord])} }) });
          }, 0);
        }
        close() {}
      };
    `,
    routeHandlers: [
      ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
      [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
      ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
      ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, lanEnabled: false, localAccess, allowedTeams: ["vibesquad"] } })],
      ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
      ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: decisions } })],
      ["**/__vibesquad/decisions/answer", async route => {
        const body = route.request().postDataJSON();
        answerPosts.push(body);
        if (answerDelayMs > 0) await new Promise(resolve => setTimeout(resolve, answerDelayMs));
        if (localAccess !== "owner") {
          return route.fulfill({ status: 403, json: { ok: false, error: "owner-only" } });
        }
        const results = (body?.answers ?? []).map(a => {
          const found = decisions.find(d => d.id === a.id);
          if (!found) return { id: a.id, choice: a.choice, status: "rejected", error: "decision superseded or closed" };
          decisions = decisions.filter(d => d.id !== a.id);
          return { id: a.id, choice: a.choice, status: "delivered" };
        });
        return route.fulfill({ json: { ok: true, results } });
      }],
      ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work: [], projects: {} } })],
      [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
      ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
      [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries: timelineEntries, hasOlder: false } })],
    ],
    url: `${baseUrl}${url}`,
  });
  return { page, answerPosts };
}

test("server: handleDecisionsAnswer still refuses non-owner callers (Tier A gate)", async () => {
  let status = 0;
  let payload = null;
  await handleDecisionsAnswer(
    { method: "POST" },
    {},
    {
      owner: false,
      sendJson: (_res, code, body) => { status = code; payload = body; },
      readBody: async () => ({ answers: [{ id: MASTER_PUSH_ASK.id, choice: "lean" }] }),
      backend: { listAgents: () => [] },
      rootDir: process.cwd(),
      appendLog: async () => ({}),
    },
  );
  assert.equal(status, 403);
  assert.match(String(payload?.error ?? ""), /owner/i);
});

test("D1 + D1c: One Chat ask strip, preserved desktop palette Decide navigation, and phone chat routing", { skip, timeout: 120_000 }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    await t.test("1440px desktop: approve master-push from One Chat without visiting Decide, plus OneChatChip reply", async () => {
      const { page, answerPosts } = await openDesk(openPage, baseUrl);
      const chat = page.locator("#shell-v2-overlord-chat");
      await chat.getByRole("textbox", { name: "Message Overlord" }).waitFor();

      const strip = chat.getByTestId("one-chat-asks-strip");
      await strip.waitFor();
      assert.match(await strip.getByTestId("one-chat-asks-toggle").innerText(), /2 asks waiting/);
      assert.equal(await strip.locator(".one-chat-asks-decide-link").count(), 1, "desktop strip keeps Decide link");
      if (shotDir) await page.screenshot({ path: path.join(shotDir, "1440-strip-collapsed.png") });

      // Expand strip and open the master-push button-only ask.
      await strip.getByTestId("one-chat-asks-toggle").click();
      const pushRow = strip.getByTestId(`one-chat-ask-${MASTER_PUSH_ASK.id}`);
      await pushRow.waitFor();
      await pushRow.getByTestId(`one-chat-ask-toggle-${MASTER_PUSH_ASK.id}`).click();
      await pushRow.getByTestId(`one-chat-ask-lean-${MASTER_PUSH_ASK.id}`).waitFor();

      // Button-only ask has NO typed reply button or textarea.
      assert.equal(await pushRow.getByTestId(`one-chat-ask-reply-chat-${MASTER_PUSH_ASK.id}`).count(), 0);
      assert.equal(await pushRow.locator("textarea").count(), 0);
      if (shotDir) await page.screenshot({ path: path.join(shotDir, "1440-strip-expanded.png") });

      // Approve directly from One Chat without visiting Decide.
      await pushRow.getByTestId(`one-chat-ask-lean-${MASTER_PUSH_ASK.id}`).click();
      await pushRow.waitFor({ state: "detached" });
      assert.equal(answerPosts.length, 1);
      assert.deepEqual(answerPosts[0].answers, [{ id: MASTER_PUSH_ASK.id, choice: "lean" }]);
      assert.ok(!page.url().includes("view=decisions"), "never navigated to Decide");

      // Remaining non-button-only ask auto-expands (1 left) and arms OneChatChip for typed reply.
      const replyRow = strip.getByTestId(`one-chat-ask-${REPLY_ASK.id}`);
      await replyRow.getByTestId(`one-chat-ask-reply-chat-${REPLY_ASK.id}`).waitFor();
      await replyRow.getByTestId(`one-chat-ask-reply-chat-${REPLY_ASK.id}`).click();
      await chat.getByText(/Answering: What debounce/).first().waitFor();
      const composer = chat.locator(".composer textarea");
      await composer.fill("Use 420ms");
      await composer.press("Enter");
      await strip.waitFor({ state: "detached" });
      assert.equal(answerPosts.length, 2);
      assert.deepEqual(answerPosts[1].answers, [{ id: REPLY_ASK.id, choice: "reply", text: "Use 420ms" }]);
      await page.close();
    });

    await t.test("desktop CommandPalette preserves Decide navigation and Decision Desk copy for older and normal asks", async () => {
      // 1. Strip-excluded/older ask opens Decide from desktop palette even while One Chat ask strip is active.
      {
        const { page } = await openDesk(openPage, baseUrl, { initialDecisions: [MASTER_PUSH_ASK, REPLY_ASK, OLDER_ASK] });
        const chat = page.locator("#shell-v2-overlord-chat");
        await chat.getByRole("textbox", { name: "Message Overlord" }).waitFor();
        await chat.getByTestId("one-chat-asks-strip").waitFor();

        await page.keyboard.press("Control+k");
        const palette = page.getByRole("dialog", { name: "Command palette" });
        const input = palette.getByTestId("command-palette-input");
        await input.fill("Older ask excluded");
        const olderOption = palette.getByRole("button", { name: /Older ask excluded/ });
        await olderOption.waitFor();
        await olderOption.click();
        await palette.locator(".boring-palette-chip").waitFor();
        await palette.getByRole("button", { name: /Open Decision Desk/ }).click();
        await palette.waitFor({ state: "detached" });
        await page.waitForFunction(() => window.location.search.includes("view=decisions"));
        assert.ok(page.url().includes("view=decisions"), "strip-excluded older ask opens Decide");
        await page.close();
      }

      // 2. Normal button-only ask keeps Decision Desk copy, refuses typed Enter submit, and opens Decide.
      {
        const { page, answerPosts } = await openDesk(openPage, baseUrl, { initialDecisions: [MASTER_PUSH_ASK, REPLY_ASK] });
        const chat = page.locator("#shell-v2-overlord-chat");
        await chat.getByRole("textbox", { name: "Message Overlord" }).waitFor();
        await chat.getByTestId("one-chat-asks-strip").waitFor();

        await page.keyboard.press("Control+k");
        const palette = page.getByRole("dialog", { name: "Command palette" });
        const input = palette.getByTestId("command-palette-input");
        await input.fill("Push Wave 4G");
        await palette.getByRole("button", { name: /Push Wave 4G/ }).waitFor();
        await input.press("Tab");
        await palette.locator(".boring-palette-chip").waitFor();

        assert.match(await palette.locator(".boring-palette-footer").innerText(), /Click Yes or No on the Decision Desk card/);
        await input.fill("yes please");
        await input.press("Enter");
        assert.match(await palette.getByRole("alert").innerText(), /directly on the Decision Desk card/);
        assert.equal(answerPosts.length, 0, "palette never submits a button-only ask");

        await palette.getByRole("button", { name: /Open Decision Desk/ }).click();
        await palette.waitFor({ state: "detached" });
        await page.waitForFunction(() => window.location.search.includes("view=decisions"));
        assert.ok(page.url().includes("view=decisions"), "button-only ask opens Decide from desktop palette");
        await page.close();
      }

      // 3. Normal non-button-only ask also opens Decide when bound and opened from desktop palette.
      {
        const { page } = await openDesk(openPage, baseUrl, { initialDecisions: [MASTER_PUSH_ASK, REPLY_ASK] });
        const chat = page.locator("#shell-v2-overlord-chat");
        await chat.getByRole("textbox", { name: "Message Overlord" }).waitFor();
        await chat.getByTestId("one-chat-asks-strip").waitFor();

        await page.keyboard.press("Control+k");
        const palette = page.getByRole("dialog", { name: "Command palette" });
        const input = palette.getByTestId("command-palette-input");
        await input.fill("What debounce");
        const normalOption = palette.getByRole("button", { name: /What debounce/ });
        await normalOption.waitFor();
        await normalOption.click();
        await palette.locator(".boring-palette-chip").waitFor();
        await input.press("Enter");
        await palette.waitFor({ state: "detached" });
        await page.waitForFunction(() => window.location.search.includes("view=decisions"));
        assert.ok(page.url().includes("view=decisions"), "normal ask opens Decide from desktop palette");
        await page.close();
      }
    });

    await t.test("non-owner read-only session and fold flag off both hide the ask strip", async () => {
      const ro = await openDesk(openPage, baseUrl, { localAccess: "read-only", initialDecisions: [MASTER_PUSH_ASK] });
      await ro.page.locator("#shell-v2-overlord-chat").waitFor();
      await ro.page.waitForTimeout(300);
      assert.equal(await ro.page.getByTestId("one-chat-asks-strip").count(), 0, "read-only sees no owner ask strip");
      await ro.page.close();

      const off = await openDesk(openPage, baseUrl, { asksFold: "0", initialDecisions: [MASTER_PUSH_ASK] });
      await off.page.locator("#shell-v2-overlord-chat").getByRole("textbox", { name: "Message Overlord" }).waitFor();
      await off.page.waitForTimeout(300);
      assert.equal(await off.page.getByTestId("one-chat-asks-strip").count(), 0, "fold=0 hides the ask strip");
      await off.page.close();
    });

    await t.test("D1c 412px phone: legitimate inline ask routes to phone chat; non-inline routes keep opening Decide", async () => {
      const { page, answerPosts } = await openDesk(openPage, baseUrl, {
        viewport: { width: 412, height: 915 },
        initialDecisions: [MASTER_PUSH_ASK, OLDER_ASK],
        timelineEntries: [...entries, CHAT_OFFER_ENTRY],
        url: "/?team=vibesquad",
      });
      await page.getByTestId("phone-cockpit").waitFor();
      // Wait for open decisions feed to hydrate before testing routing.
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="phone-needs-you"]').length > 0 || document.querySelector('[data-testid="one-chat-asks-strip"]') !== null);

      const surfaceOf = () => page.getByTestId("phone-cockpit").getAttribute("data-surface");
      const openDecideEvent = detail => page.evaluate(d => {
        window.dispatchEvent(d === undefined ? new CustomEvent("vs:open-decide") : new CustomEvent("vs:open-decide", { detail: d }));
      }, detail);

      // 1. Legitimate eligible inline needs-you ask routes to One Chat (phone chat) and reveals the ask.
      await openDecideEvent({ askId: MASTER_PUSH_ASK.id });
      await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "overlord");
      const approveBtn = page.getByTestId(`one-chat-ask-lean-${MASTER_PUSH_ASK.id}`);
      await approveBtn.waitFor();
      assert.equal(await page.getByTestId("one-chat-asks-strip").getByText(/\bDecide\b/).count(), 0, "phone strip omits Decide text");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0, "412px phone has zero horizontal overflow");
      if (shotDir) await page.screenshot({ path: path.join(shotDir, "412-phone-chat-ask.png") });

      // 2. Existing DecisionCard chat-offer in phone chat still opens Decide.
      const jumpBtn = page.locator('[data-testid^="decision-jump-"]').first();
      await jumpBtn.waitFor();
      await jumpBtn.click();
      await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "decide");

      // 3. Distinct non-inline OPEN_DECIDE routes all still open Decide.
      const nonInlineCases = [
        ["generic event (no detail)", undefined],
        ["empty askId", { askId: "" }],
        ["proposal:", { askId: "proposal:vibesquad:desk:p1" }],
        ["held:", { askId: "held:vibesquad:w1" }],
        ["blocked:", { askId: "blocked:vibesquad:w2" }],
        ["attention:", { askId: "attention:rn-overlord" }],
        ["unknown/stale id", { askId: "ny-stale-closed" }],
        ["older decision excluded from strip", { askId: OLDER_ASK.id }],
      ];
      for (const [label, detail] of nonInlineCases) {
        // Return to phone chat first so each check proves Decide is actually opened.
        await openDecideEvent({ askId: MASTER_PUSH_ASK.id });
        await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "overlord");
        await openDecideEvent(detail);
        await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "decide");
        assert.equal(await surfaceOf(), "decide", `${label} must open Decide`);
      }

      // 4. Legitimate inline ask still approves in place with revision-bound id.
      await openDecideEvent({ askId: MASTER_PUSH_ASK.id });
      await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "overlord");
      await approveBtn.waitFor();
      await approveBtn.click();
      await approveBtn.waitFor({ state: "detached" });
      assert.equal(answerPosts.length, 1);
      assert.deepEqual(answerPosts[0].answers, [{ id: MASTER_PUSH_ASK.id, choice: "lean" }]);
      assert.equal(await surfaceOf(), "overlord", "stayed in phone chat");
      await page.close();

      // 5. Read-only phone session and fold=0 cannot show the strip, so even a legitimate askId opens Decide.
      for (const [label, opts] of [
        ["read-only phone", { localAccess: "read-only", asksFold: "1" }],
        ["asks fold off on phone", { localAccess: "owner", asksFold: "0" }],
      ]) {
        const sub = await openDesk(openPage, baseUrl, {
          viewport: { width: 412, height: 915 },
          initialDecisions: [MASTER_PUSH_ASK],
          url: "/?team=vibesquad",
          ...opts,
        });
        await sub.page.getByTestId("phone-cockpit").waitFor();
        await sub.page.waitForTimeout(200);
        await sub.page.evaluate(id => {
          window.dispatchEvent(new CustomEvent("vs:open-decide", { detail: { askId: id } }));
        }, MASTER_PUSH_ASK.id);
        await sub.page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "decide");
        assert.equal(await sub.page.getByTestId("phone-cockpit").getAttribute("data-surface"), "decide", `${label} must open Decide`);
        await sub.page.close();
      }
    });

    await t.test("L2: shared pending state disables duplicate submission across strip and rail", async () => {
      const { page, answerPosts } = await openDesk(openPage, baseUrl, {
        skin: "off",
        initialDecisions: [MASTER_PUSH_ASK],
        answerDelayMs: 300,
      });
      const chat = page.locator("#shell-v2-overlord-chat");
      await chat.getByRole("textbox", { name: "Message Overlord" }).waitFor();

      const strip = chat.getByTestId("one-chat-asks-strip");
      await strip.waitFor();
      await strip.getByTestId("one-chat-asks-toggle").click();
      const stripBtn = strip.getByTestId(`one-chat-ask-lean-${MASTER_PUSH_ASK.id}`);
      await stripBtn.waitFor();

      // Open the rail Needs you row for the same decision if visible alongside One Chat.
      const railRow = page.locator(`.shell-v2-right-decision[data-need-id="${MASTER_PUSH_ASK.id}"]`);
      const railBtn = railRow.locator("button.boring-decision-choice").first();
      const hasRail = await railBtn.count();

      await stripBtn.click();
      assert.equal(await stripBtn.isDisabled(), true, "strip button disables while in flight");
      if (hasRail > 0) {
        assert.equal(await railBtn.isDisabled(), true, "rail button disables for the same in-flight id");
      }
      await strip.waitFor({ state: "detached" });
      assert.equal(answerPosts.length, 1, "only one answer POST sent");
      await page.close();
    });
  });
});
