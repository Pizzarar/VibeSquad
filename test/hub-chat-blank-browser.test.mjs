import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const teams = [
  {
    id: "vibesquad",
    name: "VibeSquad",
    color: "#9b72e8",
    paths: ["VibeSquad"],
    lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] }],
  },
];

function buildBusyOverlordEvents() {
  const events = [];
  const push = (ev) => events.push({ ...ev, seq: events.length, ts: Date.parse("2026-12-24T20:00:00Z") + events.length * 1000 });

  // Page 1 (oldest, behind Load older messages)
  push({ type: "input", owner: true, text: "Earliest owner question from page 1" });
  push({ type: "output", text: "Earliest Overlord answer from page 1." });
  push({ type: "turn_done" });

  // Pad with 25 turns so earliest question sits behind an explicit "Load older messages" click
  // even after auto-paging back past the storm to "Owner recent ask before storm".
  for (let i = 1; i <= 25; i++) {
    push({ type: "input", senderId: `rn-early-${i}`, text: `Early ping ${i}` });
    push({ type: "tool", phase: "call", id: `et-${i}`, name: "Bash", input: { command: `echo early ${i}` } });
    push({ type: "tool", phase: "result", id: `et-${i}`, output: "ok" });
    push({ type: "output", text: `Early ack ${i}.` });
    push({ type: "turn_done" });
  }

  // Recent owner exchange (older than the 60-entry tail window!)
  push({ type: "input", owner: true, text: "Owner recent ask before storm" });
  push({ type: "output", text: "Overlord direct reply before storm." });
  push({ type: "turn_done" });

  // 22 agent-started / server-ping turns -> > 66 projected entries in the tail!
  for (let i = 1; i <= 22; i++) {
    if (i % 3 === 0) {
      push({ type: "input", serverPing: true, text: `Server restart check-in ${i}` });
    } else {
      push({ type: "input", senderId: `rn-lane-${i}`, text: `Agent check-in ${i}` });
    }
    push({ type: "tool", phase: "call", id: `t-${i}`, name: "Bash", input: { command: `echo check ${i}` } });
    push({ type: "tool", phase: "result", id: `t-${i}`, output: "ok" });
    push({
      type: "output",
      text: i === 22 ? "Latest finished Overlord reply from agent turn." : `Hidden older agent reply ${i}.`,
    });
    push({ type: "turn_done" });
  }

  // Active running tool in a brand new agent-started turn (like screenshot 3.png)
  push({ type: "input", senderId: "rn-lane-live", text: "Live background ping" });
  push({ type: "tool", phase: "call", id: "t-live", name: "Bash", input: { command: "npm test" } });

  return events;
}

function pageEntries(allEntries, { direction, cursorSeq, limit }) {
  let list = allEntries;
  if (direction === "before" && typeof cursorSeq === "number") {
    list = allEntries.filter((e) => e.seqStart < cursorSeq);
  }
  const hasOlder = list.length > limit;
  const entries = list.slice(-limit);
  const first = entries[0];
  return {
    entries,
    hasOlder,
    lastSeq: allEntries.reduce((m, e) => Math.max(m, e.seqEnd ?? e.seqStart ?? -1), -1),
    startCursor: first ? { epoch: "runner", seq: first.seqStart } : null,
  };
}

test("Overlord chat stays populated across 60+ agent turns, auto-pages back to owner message, keeps latest reply, survives idle<->running and Load older messages, holds scroll and draft", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const allEntries = toTimeline(buildBusyOverlordEvents());
    assert.ok(allEntries.length > 90, `expected >90 entries, got ${allEntries.length}`);

    let lead = {
      id: "rn-hub-live",
      title: "Overlord",
      status: "running",
      model: "claude-opus-4-6",
      cwd: "/workspace/VibeSquad",
      provider: "claude",
      labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "10" },
    };

    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1600, height: 900 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: [${JSON.stringify(lead)}] });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const direction = url.searchParams.get("direction") || "tail";
            const limit = Number(url.searchParams.get("limit") || 60);
            const beforeRaw = url.searchParams.get("before") ?? url.searchParams.get("cursor");
            let cursorSeq;
            if (beforeRaw) {
              try {
                const parsed = JSON.parse(beforeRaw);
                cursorSeq = typeof parsed === "number" ? parsed : parsed?.seq;
              } catch {
                cursorSeq = Number(beforeRaw);
              }
            }
            return route.fulfill({ json: pageEntries(allEntries, { direction, cursorSeq, limit }) });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) return route.fulfill({ json: { agent: lead, project: null } });
          if (pathname.endsWith("/runner/agents")) {
            const archived = url.searchParams.get("archived") === "1";
            return route.fulfill({ json: { enabled: true, agents: archived ? [] : [lead] } });
          }
          if (pathname.endsWith("/health")) return route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, exposedIps: [] } });
          if (pathname.endsWith("/runner/status")) return route.fulfill({ json: { enabled: true } });
          if (pathname.endsWith("/first-run/status")) return route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } });
          if (pathname.endsWith("/log")) return route.fulfill({ json: [] });
          if (pathname.endsWith("/decisions") || pathname.endsWith("/proposals/find")) return route.fulfill({ json: { ok: true, items: [] } });
          if (pathname.endsWith("/proposals/stages")) return route.fulfill({ json: { ok: true, stages: {} } });
          if (pathname.includes("/scheduler/")) return route.fulfill({ json: { ok: true, projects: {}, work: [], events: [], pending: {} } });
          if (pathname.endsWith("/leave")) return route.fulfill({ json: { ok: true, projects: [] } });
          if (pathname.includes("/conference/")) return route.fulfill({ json: { ok: true, rooms: [] } });
          return route.fulfill({ json: { ok: true } });
        }],
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad`);
    const chat = page.locator("#shell-v2-overlord-chat");
    const scroller = chat.locator(".timeline");
    const box = chat.getByRole("textbox", { name: /Message Overlord/i });

    // 1. Auto-paged back to show owner's message & reply AND newest finished reply from agent turn.
    await chat.getByText("Owner recent ask before storm").waitFor({ timeout: 5000 });
    await chat.getByText("Overlord direct reply before storm.").waitFor({ timeout: 5000 });
    await chat.getByText("Latest finished Overlord reply from agent turn.").waitFor({ timeout: 5000 });

    // Incoming agent traffic & older agent replies stay folded, and earliest question stays lazy behind Load older.
    const initialText = await chat.innerText();
    assert.doesNotMatch(initialText, /Earliest owner question from page 1/);
    assert.doesNotMatch(initialText, /Hidden older agent reply 21\./);
    assert.doesNotMatch(initialText, /Agent check-in 22/);
    assert.match(initialText, /backstage check-ins? handled/);
    assert.match(initialText, /1 tool, 1 still running/);

    // Draft survives everything below.
    await box.fill("My unsent owner draft");

    // 2. Multiple idle <-> running status transitions must never drop messages or clear draft.
    for (const nextStatus of ["idle", "running", "idle", "running"]) {
      lead = { ...lead, status: nextStatus };
      await page.evaluate((ag) => window.__emitRunner({ kind: "roster", agents: [ag] }), lead);
      await page.waitForTimeout(250);
      const txt = await chat.innerText();
      assert.match(txt, /Owner recent ask before storm/, `owner message disappeared on status=${nextStatus}`);
      assert.match(txt, /Overlord direct reply before storm\./, `owner reply disappeared on status=${nextStatus}`);
      assert.match(txt, /Latest finished Overlord reply from agent turn\./, `latest reply disappeared on status=${nextStatus}`);
      assert.equal(await box.inputValue(), "My unsent owner draft", `draft cleared on status=${nextStatus}`);
    }

    // Save screenshot of the fixed Overlord chat before Load older messages.
    const shotDir = join(homedir(), ".cache", "vs-test-tmp", "hub-chat-blank");
    await mkdir(shotDir, { recursive: true });
    await page.screenshot({ path: join(shotDir, "fixed-overlord-chat.png") });

    // 3. Load older messages -> verify earliest owner message appears, then survives idle<->running and scroll holds!
    const loadOlderBtn = chat.getByTestId("tl-load-older-btn");
    await loadOlderBtn.waitFor();
    await loadOlderBtn.click();
    await chat.getByText("Earliest owner question from page 1").waitFor({ timeout: 5000 });
    await chat.getByText("Earliest Overlord answer from page 1.").waitFor({ timeout: 5000 });

    // Scroll up into history (unpinned) and record scrollTop.
    await scroller.evaluate((el) => { el.scrollTop = 100; });
    await page.waitForTimeout(100);
    const scrollBefore = await scroller.evaluate((el) => el.scrollTop);
    assert.ok(scrollBefore < 250, `expected scrolled-up position, got ${scrollBefore}`);

    for (const nextStatus of ["idle", "running", "idle"]) {
      lead = { ...lead, status: nextStatus };
      await page.evaluate((ag) => window.__emitRunner({ kind: "roster", agents: [ag] }), lead);
      await page.waitForTimeout(250);
      const txt = await chat.innerText();
      assert.match(txt, /Earliest owner question from page 1/, `older page dropped on status=${nextStatus}`);
      assert.match(txt, /Owner recent ask before storm/, `owner message dropped on status=${nextStatus}`);
      assert.match(txt, /Latest finished Overlord reply from agent turn\./, `latest reply dropped on status=${nextStatus}`);
      assert.equal(await box.inputValue(), "My unsent owner draft", `draft cleared on status=${nextStatus}`);
      const scrollAfter = await scroller.evaluate((el) => el.scrollTop);
      assert.ok(Math.abs(scrollAfter - scrollBefore) <= 5, `scroll jumped from ${scrollBefore} to ${scrollAfter} on status=${nextStatus}`);
    }
  });
});

test("auto-page continues into predecessor lead when live lead has 60+ agent-only turns", { skip, timeout: 120_000 }, async (t) => {
  const pred = {
    id: "rn-hub-pred",
    title: "(old) Hub0",
    status: "closed",
    archivedAt: "2026-12-24T19:50:00Z",
    model: "claude-opus-4-6",
    cwd: "/workspace/VibeSquad",
    provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "former-lead", ord: "0" },
  };
  let cur = {
    id: "rn-hub-cur",
    title: "Overlord",
    status: "idle",
    model: "claude-opus-4-6",
    cwd: "/workspace/VibeSquad",
    provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1", "vs.handoff-from": "rn-hub-pred" },
  };

  const predEntries = toTimeline([
    { seq: 0, ts: Date.parse("2026-12-24T19:00:00Z"), type: "input", owner: true, text: "Predecessor owner question" },
    { seq: 1, ts: Date.parse("2026-12-24T19:00:10Z"), type: "output", text: "Predecessor owner reply." },
    { seq: 2, ts: Date.parse("2026-12-24T19:00:20Z"), type: "turn_done" },
  ]);

  const curEvents = [
    { seq: 0, ts: Date.parse("2026-12-24T19:51:00Z"), type: "input", text: "You are ★ HUB ord1, the successor lead for lane `vibesquad` (handoff trigger=cap from rn-hub-pred)." },
  ];
  for (let i = 1; i <= 25; i++) {
    const base = curEvents.length;
    curEvents.push(
      { seq: base, ts: Date.parse("2026-12-24T20:00:00Z") + base * 1000, type: "input", senderId: `rn-w-${i}`, text: `Worker ping ${i}` },
      { seq: base + 1, ts: Date.parse("2026-12-24T20:00:00Z") + (base + 1) * 1000, type: "tool", phase: "call", id: `wt-${i}`, name: "Bash", input: { command: `echo ${i}` } },
      { seq: base + 2, ts: Date.parse("2026-12-24T20:00:00Z") + (base + 2) * 1000, type: "tool", phase: "result", id: `wt-${i}`, output: "ok" },
      { seq: base + 3, ts: Date.parse("2026-12-24T20:00:00Z") + (base + 3) * 1000, type: "output", text: i === 25 ? "Current lead newest reply." : `Current hidden reply ${i}.` },
      { seq: base + 4, ts: Date.parse("2026-12-24T20:00:00Z") + (base + 4) * 1000, type: "turn_done" },
    );
  }
  const curEntries = toTimeline(curEvents);
  assert.ok(curEntries.length > 75);

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1600, height: 900 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: [${JSON.stringify(cur)}] });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            const direction = url.searchParams.get("direction") || "tail";
            const limit = Number(url.searchParams.get("limit") || 60);
            const beforeRaw = url.searchParams.get("before") ?? url.searchParams.get("cursor");
            let cursorSeq;
            if (beforeRaw) {
              try {
                const parsed = JSON.parse(beforeRaw);
                cursorSeq = typeof parsed === "number" ? parsed : parsed?.seq;
              } catch {
                cursorSeq = Number(beforeRaw);
              }
            }
            const src = id === "rn-hub-pred" ? predEntries : curEntries;
            return route.fulfill({ json: pageEntries(src, { direction, cursorSeq, limit }) });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const id = decodeURIComponent(agMatch[1]);
            return route.fulfill({ json: { agent: id === "rn-hub-pred" ? pred : cur, project: null } });
          }
          if (pathname.endsWith("/runner/agents")) {
            const archived = url.searchParams.get("archived") === "1";
            return route.fulfill({ json: { enabled: true, agents: archived ? [pred] : [cur] } });
          }
          if (pathname.endsWith("/health")) return route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, exposedIps: [] } });
          if (pathname.endsWith("/runner/status")) return route.fulfill({ json: { enabled: true } });
          if (pathname.endsWith("/first-run/status")) return route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } });
          if (pathname.endsWith("/log")) return route.fulfill({ json: [] });
          if (pathname.endsWith("/decisions") || pathname.endsWith("/proposals/find")) return route.fulfill({ json: { ok: true, items: [] } });
          if (pathname.endsWith("/proposals/stages")) return route.fulfill({ json: { ok: true, stages: {} } });
          if (pathname.includes("/scheduler/")) return route.fulfill({ json: { ok: true, projects: {}, work: [], events: [], pending: {} } });
          if (pathname.endsWith("/leave")) return route.fulfill({ json: { ok: true, projects: [] } });
          if (pathname.includes("/conference/")) return route.fulfill({ json: { ok: true, rooms: [] } });
          return route.fulfill({ json: { ok: true } });
        }],
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad`);
    const chat = page.locator("#shell-v2-overlord-chat");
    await chat.getByText("Predecessor owner question").waitFor({ timeout: 5000 });
    await chat.getByText("Predecessor owner reply.").waitFor({ timeout: 5000 });
    await chat.getByText("Current lead newest reply.").waitFor({ timeout: 5000 });
    assert.equal(await chat.getByTestId("tl-empty-indicator").count(), 0);

    // Status flip keeps predecessor owner message AND current lead latest reply!
    cur = { ...cur, status: "running" };
    await page.evaluate((ag) => window.__emitRunner({ kind: "roster", agents: [ag] }), cur);
    await page.waitForTimeout(250);
    const txt = await chat.innerText();
    assert.match(txt, /Predecessor owner question/);
    assert.match(txt, /Current lead newest reply\./);
  });
});
