// idea-3139 S1 (clock only): an open tool call shows a ticking elapsed clock and nothing else.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { computeBackstageRuns } from "../src/oneChatBackstage.ts";
import { formatElapsed, openToolEntries, toolStartMs } from "../src/toolRows.ts";
import { isFailedTool } from "../src/toolRuns.ts";
import { SECOND_TICK_MS, secondTickValue, subscribeSecond } from "../src/useSecondTick.ts";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const T0 = 1700000000000;
const log = (...rows) => toTimeline(rows.map(([type, fields = {}], seq) => ({ type, seq, ts: T0 + seq * 1000, ...fields })));
const call = (id, input = { command: "npm test" }) => ["tool", { phase: "call", id, name: "Bash", input }];
const result = (id) => ["tool", { phase: "result", id }];
const owner = ["input", { owner: true, text: "Run it" }];
const openIds = (entries, status = "running") => [...openToolEntries(entries, status)].map((e) => e.item.callId);

test("elapsed text: whole seconds, padded minutes, never negative", () => {
  assert.deepEqual([-500, 0, 999, 12_900, 59_999, 64_000, 754_000, 4_503_000].map(formatElapsed),
    ["0s", "0s", "0s", "12s", "59s", "1m 04s", "12m 34s", "75m 03s"]);
});

test("start time: own startedAt, else the row timestamp, else none", () => {
  const at = new Date(T0).toISOString();
  assert.equal(toolStartMs({ item: { startedAt: at }, timestamp: new Date(T0 + 5).toISOString() }), T0);
  assert.equal(toolStartMs({ item: {}, timestamp: at }), T0);
  assert.equal(toolStartMs({ item: {} }), null);
  assert.equal(toolStartMs({ item: {}, timestamp: "junk" }), null);
  // A status update must not move the start of a row the runner already stamped.
  const [, row] = log(owner, call("a"), ["tool", { phase: "update", id: "a", status: "in_progress" }]);
  assert.equal(toolStartMs(row), T0 + 1000);
});

test("only calls of a live agent's current turn are open", () => {
  assert.deepEqual(openIds(log(owner, call("a"), call("b"), result("a"))), ["b"]);
  assert.deepEqual(openIds(log(owner, call("a")), undefined), ["a"]);
  assert.deepEqual(openIds(log(owner, call("a")), "idle"), []);
  // The log keeps "running" for ever on a call its process never finished: no clock once that turn is over.
  assert.deepEqual(openIds(log(owner, call("lost"), ["status", { status: "lost" }], owner, call("now"))), ["now"]);
  assert.deepEqual(openIds(log(owner, call("cut"), ["turn_done"], owner)), []);
  assert.deepEqual(openIds([...log(owner, call("old")), { item: { type: "provider_switch" } }, ...log(owner, call("new"))]), ["new"]);
});

test("an open tool is never folded into backstage; it folds once finished", () => {
  const ping = ["input", { senderId: "rn-lane-1", text: "Lane report" }];
  const runsOf = (entries, compact) => computeBackstageRuns(entries, compact, {
    hasVsFence: () => false, isFailedTool, isOpenTool: (e) => openToolEntries(entries, "running").has(e),
  });
  for (const compact of [true, false]) {
    const live = log(ping, call("a"), result("a"), call("b"));
    const runs = runsOf(live, compact);
    assert.deepEqual(live.map((e) => runs.has(e)), [true, true, false]);
    assert.equal(runs.get(live[0]).count, 1);
    const done = log(ping, call("a"), result("a"), call("b"), result("b"));
    assert.deepEqual(done.map((e) => runsOf(done, compact).has(e)), [true, true, true]);
    // A turn cut mid-call stays folded: that call is not running.
    const cut = log(ping, call("a"), ["status", { status: "lost" }]);
    assert.deepEqual(cut.map((e) => runsOf(cut, compact).has(e)), [true, true]);
  }
});

test("one shared interval, running only while something subscribes", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: T0 });
  const set = t.mock.method(globalThis, "setInterval");
  const clear = t.mock.method(globalThis, "clearInterval");
  let a = 0, b = 0;
  const offA = subscribeSecond(() => a++);
  const offB = subscribeSecond(() => b++);
  assert.equal(set.mock.callCount(), 1);
  t.mock.timers.tick(SECOND_TICK_MS * 2);
  assert.deepEqual([a, b, secondTickValue()], [2, 2, T0 + 2000]);
  offA();
  assert.equal(clear.mock.callCount(), 0);
  offB();
  assert.equal(clear.mock.callCount(), 1);
  t.mock.timers.tick(SECOND_TICK_MS * 3);
  assert.deepEqual([a, b], [2, 2]);
  subscribeSecond(() => {})();
  assert.equal(set.mock.callCount(), 2, "restarts after the last unsubscribe");
});

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const teams = [{ id: "project", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "feature", name: "Feature" }] }];
const agents = [
  { id: "rn-overlord", title: "Overlord", labels: { team: "project", lane: "hub", role: "lead" } },
  { id: "rn-lead", title: "Feature Lead", labels: { team: "project", lane: "feature", role: "lead" } },
].map((a) => ({ ...a, status: "running", cwd: "/workspace/project", provider: "codex" }));
const secs = (text) => { const m = /(?:(\d+)m )?(\d+)s$/.exec(text.trim()); return Number(m[1] ?? 0) * 60 + Number(m[2]); };
const longName = "mcp__vibesquad__run_selected_timeline_verification";
const longCommand = "npm test -- --suite desk --reporter spec --test-name-pattern=timeline";

test("Timeline and One Chat rows tick, and the clock goes when the call finishes", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 240_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    for (const [name, agent, width, height, row] of [
      ["timeline-1920", "rn-lead", 1920, 1080, '[data-testid="tl-tool-row"]'],
      ["timeline-1440", "rn-lead", 1440, 900, '[data-testid="tl-tool-row"]'],
      ["one-chat-412", "rn-overlord", 412, 844, '[data-testid="tl-tool-row"]'],
      ["one-chat-320", "rn-overlord", 320, 640, '[data-testid="tl-tool-row"]'],
      ["one-chat-1920", "rn-overlord", 1920, 1080, ".shell-v2-chat-tool"],
    ]) await t.test(name, async () => {
      const normalRow = name !== "one-chat-1920";
      const now = Date.now();
      let finished = false;
      const entries = () => toTimeline([
        { type: "input", seq: 0, ts: now - 70_000, ...(agent === "rn-overlord" ? { senderId: "rn-lane-1" } : { owner: true }), text: "Run the suite" },
        { type: "tool", seq: 1, ts: now - 68_000, phase: "call", id: "done", name: "Read", input: {} },
        { type: "tool", seq: 2, ts: now - 67_000, phase: "result", id: "done" },
        { type: "tool", seq: 3, ts: now - 58_000, phase: "call", id: "open", name: normalRow ? longName : "Bash", input: { command: longCommand } },
        ...(finished ? [{ type: "tool", seq: 4, ts: now, phase: "result", id: "open" }] : []),
      ]).map((e) => e.item.callId === "open" ? { ...e, item: { ...e.item, detail: { type: "shell", command: longCommand } } } : e);
      const { page } = await openPage({
        url: null,
        contextOptions: { viewport: { width, height }, colorScheme: "dark" },
        initScript: `
          localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
          ${agent === "rn-overlord" ? `localStorage.setItem("vs.shell", "v2");` : ""}
          localStorage.setItem("vs.firstRunDone", "1");
          localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme": "dark", "app.vibe": "boring"}));
          window.EventSource = class {
            constructor() {
              window.emitRunner = event => this.onmessage({ data: JSON.stringify(event) });
              setTimeout(() => { this.onopen(); window.emitRunner({ kind: "roster", agents: ${JSON.stringify(agents)} }); }, 0);
            }
            close() {}
          };`,
        routeHandlers: [
          ["**/api/teams", (r) => r.fulfill({ json: { teams, folders: [] } })],
          [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
          ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
          ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false } })],
          ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
          [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: entries(), hasOlder: false } })],
        ],
      });
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      if (width === 320) {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 24, bottom: 16, left: 8, right: 8 } });
      }
      // One Chat's compact rows live in the cockpit's right rail; an agent URL opens the full pane instead.
      await page.goto(`${baseUrl}/?team=project&${agent === "rn-overlord" ? "focus=needs-you" : `agent=${agent}`}`);
      if (width < 768) {
        await page.locator("#shell-v2-phone-tab-chat").click();
        assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");
      }
      const clock = page.locator(`${row} [data-testid="tl-tool-clock"]`).filter({ visible: true });
      await clock.first().waitFor({ timeout: 15_000 });
      if (process.env.VS_TEST_TOOL_ROW_SHOTS && (width === 412 || width === 1440)) {
        await clock.locator("xpath=ancestor::*[@data-testid='boring-toolrow']").screenshot({ path: join(process.env.VS_TEST_TOOL_ROW_SHOTS, `${name}.png`) });
      }
      if (normalRow) {
        const summary = page.getByTestId("boring-toolrow").filter({ hasText: longName });
        const { label, target, status, bounds } = await summary.evaluate((el) => {
          const rect = (selector) => el.querySelector(selector).getBoundingClientRect().toJSON();
          return { label: rect(".tool-name"), target: rect(".bt-target"), status: rect(".bt-status"), bounds: el.getBoundingClientRect().toJSON() };
        });
        assert.ok(target.width >= 100, `command preview needs usable space: ${target.width}px`);
        assert.ok(status.right <= bounds.right + 1, "status fits inside the row");
        if (width < 768) assert.ok(target.top >= label.bottom, "phone command preview has its own line");
        else assert.ok(target.top < label.bottom && target.left >= label.right, "desktop stays on one line");
        assert.equal(await summary.locator(".tool-name").getAttribute("title"), longName);
        assert.equal(await summary.locator(".bt-target").getAttribute("title"), longCommand);
        const details = summary.locator("xpath=..").getByTestId("tl-tool-detail");
        const wasOpen = await details.isVisible();
        await summary.locator(".tool-name").click();
        assert.equal(await details.isVisible(), !wasOpen);
        await summary.locator(".tool-name").click();
        assert.equal(await details.isVisible(), wasOpen);
      }
      assert.equal(await clock.count(), 1, "only the open call has a clock");
      const first = secs(await clock.innerText());
      assert.ok(first >= 58, `counts from the call, not from mount: ${first}`);
      await page.waitForFunction(([sel, from]) => {
        const m = /(?:(\d+)m )?(\d+)s$/.exec(document.querySelector(sel)?.textContent.trim() ?? "");
        return m && Number(m[1] ?? 0) * 60 + Number(m[2]) >= from + 2;
      }, [`${row} [data-testid="tl-tool-clock"]`, first], { timeout: 6_000 });
      const box = await clock.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width, `clock inside the viewport: ${JSON.stringify(box)}`);
      assert.deepEqual(await clock.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const cell = el.closest(".bt-dur") ?? el;
        const hits = [...cell.parentElement.children].filter((o) => {
          const b = o.getBoundingClientRect();
          return o !== cell && b.width > 0 && b.left < r.right - 0.5 && b.right > r.left + 0.5 && b.top < r.bottom && b.bottom > r.top;
        });
        return { onTop: el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)), overlaps: hits.map((o) => o.className), cut: el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0 };
      }), { onTop: true, overlaps: [], cut: false });
      if (process.env.S1_SHOTS_DIR) {
        await page.waitForFunction((sel) => /1m 0\ds$/.test(document.querySelector(sel)?.textContent ?? ""), `${row} [data-testid="tl-tool-clock"]`, { timeout: 15_000 });
        mkdirSync(process.env.S1_SHOTS_DIR, { recursive: true });
        await page.screenshot({ path: join(process.env.S1_SHOTS_DIR, `${name}.png`) });
      }
      finished = true;
      await page.evaluate((agentId) => window.emitRunner({ kind: "timeline", agentId }), agent);
      await clock.first().waitFor({ state: "detached", timeout: 10_000 });
      assert.deepEqual(errors, []);
      await page.close();
    });
  });
});
