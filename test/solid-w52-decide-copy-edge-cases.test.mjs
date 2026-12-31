import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const browserTest = { skip, timeout: 120_000 };
const worker = {
  id: "rn-sleepy-w52",
  title: "Sleepy Worker",
  status: "idle",
  provider: "codex",
  cwd: "/workspace/sleepy",
  labels: { team: "sleepy", lane: "desk", role: "worker" },
};
const registry = {
  folders: [{ name: "Sleep", asleep: true }],
  teams: [
    { id: "awake", name: "Awake", lanes: [{ id: "hub", name: "Hub", hub: true }] },
    { id: "sleepy", name: "Sleepy", folder: "Sleep", lanes: [{ id: "desk", name: "Desk" }] },
    { id: "dozing", name: "Dozing", folder: "Sleep", lanes: [{ id: "desk", name: "Desk" }] },
  ],
};
const minutesAgo = (minutes) => Date.now() - minutes * 60_000 - 10_000;
const decision = (id, squad, minutes, extra = {}) => ({
  id, squad, lane: "desk", kind: "yesno", ts: minutesAgo(minutes),
  ask: `Ask ${id}?`, decides: "Test the Decide feed", lean: "Yes", alts: ["No"],
  ...extra,
});

async function visit(t, { items, chatAsks = [], unreadable = 0, jump = false, width = 1920 }, check) {
  const entries = [{
    item: { type: "assistant_message", text: "```vs:decision\nsummary: Jumped chat ask?\ndecides: Test asleep scope\ndo: Yes\nalt: No\n```" },
    timestamp: new Date(minutesAgo(120)).toISOString(),
    seqStart: 1,
  }];
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + (jump ? "/?team=sleepy&calm=1&agent=rn-sleepy-w52&focus=1" : "/?team=awake&calm=1&view=decisions"),
      contextOptions: { viewport: { width, height: width === 320 ? 720 : 1080 } },
      initScript: `
        localStorage.setItem("vs.skin", "off");
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.firstRunDone", "1");
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify([worker])} }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/api/auth/status", route => route.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({
          json: { items, chatAsks, chatAsksOk: true, chatAsksUnreadable: unreadable, agentsOk: true },
        })],
        [/\/runner\/agents\/rn-sleepy-w52\/timeline\?/, route => route.fulfill({ json: { entries, hasOlder: false } })],
      ],
    });
    if (jump) {
      await page.getByTestId("decision-card-inline").filter({ hasText: "Jumped chat ask?" })
        .getByRole("button", { name: /open in decide/i }).click();
      await page.getByTestId("decide-chat-asks").locator('[data-targeted="true"]').waitFor();
    }
    if (width === 320) await page.locator("#shell-v2-phone-tab-needs").click();
    await page.getByTestId("boring-decision-desk").waitFor();
    await check(page);
  });
}

const feedMeta = (page) => page.getByTestId("boring-decision-feed").locator(".boring-decision-section-meta");

test("idea-4097: a jumped asleep chat ask names the awake total with the asleep pill off", browserTest, async (t) => {
  await visit(t, { items: [decision("awake", "awake", 1)], jump: true }, async (page) => {
    assert.doesNotMatch(await page.getByTestId("boring-decision-pill-sleepy").getAttribute("class"), /\bon\b/);
    assert.match(await feedMeta(page).innerText(), /2 in view \(incl\. asleep\) · 1 in awake projects/);
  });
});

test("idea-4097: all asleep asks are in the feed after the jump, so the banner disappears", browserTest, async (t) => {
  await visit(t, { items: [decision("awake", "awake", 1)], jump: true }, async (page) => {
    assert.equal(await page.getByTestId("decide-asleep-scope").count(), 0);
  });
});

function hiddenChat(projectId, minutes) {
  const ts = minutesAgo(minutes);
  return {
    projectId, projectName: projectId, agentId: worker.id, agentTitle: worker.title, ts,
    offer: {
      id: "hidden-chat", summary: "Hidden chat ask?", decides: "Check the hidden chat age",
      action: "Yes", alternatives: ["No"], answered: false,
      sourceRef: `message:${worker.id}/${new Date(ts).toISOString()}`,
    },
  };
}

test("idea-4103: a jumped chat ask cannot set the oldest age of a hidden chat ask and decision", browserTest, async (t) => {
  await visit(t, {
    items: [decision("awake", "awake", 1), decision("hidden-decision", "sleepy", 15)],
    chatAsks: [hiddenChat("sleepy", 8)],
    jump: true,
  }, async (page) => {
    const banner = page.getByTestId("decide-asleep-scope");
    assert.match(await banner.innerText(), /oldest ask 15m/);
    assert.match(await banner.innerText(), /2 asks in asleep projects not shown/);
    await banner.getByRole("button", { name: "Show them" }).click();
    await page.getByText("Hidden chat ask?", { exact: true }).waitFor();
    await page.getByText("Ask hidden-decision?", { exact: true }).waitFor();
    assert.equal(await banner.count(), 0);
  });
});

test("idea-4103: a revealed asleep decision cannot set the age of hidden chat in another project", browserTest, async (t) => {
  await visit(t, {
    items: [decision("revealed-decision", "sleepy", 45)],
    chatAsks: [hiddenChat("dozing", 8)],
  }, async (page) => {
    const banner = page.getByTestId("decide-asleep-scope");
    assert.match(await banner.innerText(), /2 asks.*oldest ask 45m/);
    await page.getByTestId("boring-decision-pill-sleepy").click();
    await page.getByText("Ask revealed-decision?", { exact: true }).waitFor();
    assert.match(await banner.innerText(), /1 ask.*oldest ask 8m/);
  });
});

test("idea-4097: an older-only fold explains why its questions are outside the count", browserTest, async (t) => {
  await visit(t, { items: [decision("older", "awake", 1, { older: true })] }, async (page) => {
    const note = await page.locator("#boring-decision-deferred-note").innerText();
    assert.match(note, /Older questions that are probably settled\. They are not in the count\./);
    assert.doesNotMatch(note, /creative question per project/);
  });
});

test("idea-4097: zero known asks with unreadable chats keep the feed count unavailable", browserTest, async (t) => {
  for (const jump of [false, true]) {
    const items = jump ? [] : [decision("older", "awake", 1, { older: true })];
    await visit(t, { items, jump, unreadable: 1 }, async (page) => {
      assert.equal(await page.getByTestId("one-decide-count").innerText(), "Count unavailable");
      const meta = await feedMeta(page).innerText();
      assert.match(meta, /count unavailable/i);
      assert.doesNotMatch(meta, /0\+/);
    });
  }
});

test("the asleep banner fits and Show them works at 320px with a phone safe area", browserTest, async (t) => {
  await visit(t, { items: [decision("hidden-decision", "sleepy", 15)], width: 320 }, async (page) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 24, bottom: 16 } });
    const banner = page.getByTestId("decide-asleep-scope");
    await banner.waitFor();
    const { x, y, width, height } = await banner.boundingBox();
    assert.ok(x >= 0 && x + width <= 320, "the banner fits within the phone width");
    assert.ok(y >= 24 && y + height <= 704, "the banner fits inside the vertical safe area");
    await banner.getByRole("button", { name: "Show them" }).click();
    await page.getByText("Ask hidden-decision?", { exact: true }).waitFor();
    assert.equal(await banner.count(), 0);
  });
});
