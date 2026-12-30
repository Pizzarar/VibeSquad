// Browser test for idea-3549 & idea-3561:
// - Opening Decide directly lists server-indexed vs:decision asks from worker, Buddy, and non-hub lead chats
//   WITHOUT fetching every agent's transcript into the browser (0 timeline requests).
// - An ask already logged as a needs-you is shown ONCE, not twice.
// - Shell v2 header badge, top-nav badge, rail badge, Classic top-bar badge, and Decide page all agree.
// - Answering a chat ask from Decide sends to the chat that asked and removes the card and decrements counts.
// - Screenshots captured at 1440x900 and 390x844 when VS_DECIDE_SHOT_DIR is set.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const SHOT_DIR = process.env.VS_TEST_SHOT_DIR || process.env.VS_TEST_DECIDE_SHOT_DIR || "";

const REGISTRY = {
  folders: [],
  teams: [
    {
      id: "alpha",
      name: "Alpha",
      color: "#8b5cf6",
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "feat", name: "Feature" },
      ],
    },
    {
      id: "beta",
      name: "Beta",
      color: "#14b8a6",
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "ui", name: "UI" },
      ],
    },
  ],
};

const overlord = { id: "rn-overlord-srv", title: "Overlord", status: "idle", provider: "codex", cwd: "/repo/alpha", labels: { team: "alpha", lane: "hub", role: "lead", backend: "runner" } };
const worker = { id: "rn-worker-srv", title: "Worker Bee", status: "idle", provider: "codex", cwd: "/repo/alpha", labels: { team: "alpha", lane: "feat", role: "worker", backend: "runner" } };
const buddy = { id: "rn-buddy-srv", title: "Buddy", status: "idle", provider: "codex", cwd: "/repo/alpha", labels: { team: "alpha", lane: "feat", role: "brainstorm", backend: "runner" } };
const lead = { id: "rn-lead-srv", title: "UI Lead", status: "idle", provider: "codex", cwd: "/repo/beta", labels: { team: "beta", lane: "ui", role: "lead", backend: "runner" } };
const allAgents = [overlord, worker, buddy, lead];

const t0 = Date.now() - 120_000;
const iso = (offsetMs) => new Date(t0 + offsetMs).toISOString();

function makeState() {
  const mirrorRef = `message:${worker.id}/${iso(5000)}`;
  return {
    timelineHits: [],
    inputsSent: [],
    decisions: [
      {
        id: "ny-00000000000000000042",
        source: "log",
        squad: "alpha",
        squadName: "Alpha",
        lane: "feat",
        askerId: worker.id,
        ask: "Mirrored logged ask?",
        decides: "Logged once",
        lean: "Keep logged card",
        alts: ["Skip"],
        kind: "yesno",
        structured: true,
        rawText: "Mirrored logged ask?",
        sourceRef: mirrorRef,
        ts: t0 + 5000,
        ageMs: 115_000,
      },
    ],
    chatAsks: [
      {
        projectId: "alpha",
        projectName: "Alpha",
        laneLabel: "feat",
        agentId: worker.id,
        agentTitle: "Worker Bee",
        ts: t0 + 1000,
        offer: {
          id: "decision-p:alpha:*:feat:w1",
          summary: "Ship worker patch?",
          decides: "Lands fix now",
          action: "Merge worker patch",
          alternatives: ["Wait for CI"],
          riffLane: "feat",
          sourceRef: `message:${worker.id}/${iso(1000)}`,
          answered: false,
        },
      },
      {
        projectId: "alpha",
        projectName: "Alpha",
        laneLabel: "feat",
        agentId: buddy.id,
        agentTitle: "Buddy",
        ts: t0 + 2000,
        offer: {
          id: "decision-p:alpha:*:feat:b1",
          summary: "Which icon style?",
          decides: "Picks toolbar icons",
          action: "",
          kind: "answer",
          alternatives: [],
          riffLane: "feat",
          sourceRef: `message:${buddy.id}/${iso(2000)}`,
          answered: false,
        },
      },
      {
        projectId: "beta",
        projectName: "Beta",
        laneLabel: "ui",
        agentId: lead.id,
        agentTitle: "UI Lead",
        ts: t0 + 3000,
        offer: {
          id: "decision-p:beta:*:ui:l1",
          summary: "Freeze beta layout?",
          decides: "Locks CSS tokens",
          action: "Freeze tokens",
          alternatives: ["Keep tuning"],
          riffLane: "ui",
          sourceRef: `message:${lead.id}/${iso(3000)}`,
          answered: false,
        },
      },
      {
        projectId: "alpha",
        projectName: "Alpha",
        laneLabel: "feat",
        agentId: worker.id,
        agentTitle: "Worker Bee",
        ts: t0 + 5000,
        offer: {
          id: "decision-p:alpha:*:feat:mir1",
          summary: "Mirrored logged ask?",
          decides: "Logged once",
          action: "Keep logged card",
          alternatives: ["Skip"],
          riffLane: "feat",
          sourceRef: mirrorRef,
          answered: false,
        },
      },
    ],
  };
}

function makeRoutes(state, { chatAsksOk = true, chatAsksUnreadable = 0 } = {}) {
  return [
    ["**/api/teams", (r) => r.fulfill({ json: REGISTRY })],
    ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
    ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
    ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
    ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
    [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
    [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
    ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
    ["**/__vibesquad/settings", (r) => r.fulfill({ json: { userName: "Owner", dismissedCards: [] } })],
    ["**/__vibesquad/decisions", (r) => {
      state.decisionsHits = (state.decisionsHits ?? 0) + 1;
      return r.fulfill({
        json: { ok: true, items: state.decisions, count: state.decisions.length, chatAsks: state.chatAsks, chatAsksOk, chatAsksUnreadable, agentsOk: true, generatedAt: new Date().toISOString() },
      });
    }],
    [/\/runner\/agents\/([^/]+)\/timeline/, (r) => {
      state.timelineHits.push(r.request().url());
      return r.fulfill({ json: { entries: [], hasOlder: false } });
    }],
    [/\/runner\/agents\/([^/]+)\/input/, async (r) => {
      const m = new URL(r.request().url()).pathname.match(/\/runner\/agents\/([^/]+)\/input/);
      const agentId = m ? decodeURIComponent(m[1]) : "";
      const body = JSON.parse(r.request().postData() || "{}");
      state.inputsSent.push({ agentId, body });
      state.chatAsks = state.chatAsks.filter((a) => !(a.agentId === agentId && body.text?.includes(a.offer.action)));
      return r.fulfill({ json: { ok: true } });
    }],
  ];
}

function rosterInit(shell, skin = "off") {
  return `
    localStorage.setItem("vs.skin", ${JSON.stringify(skin)});
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", ${JSON.stringify(shell)});
    localStorage.setItem("vs.theme", "dark");
    localStorage.setItem("vs.firstRunDone", "1");
    window.EventSource = class {
      constructor() {
        setTimeout(() => {
          this.onopen?.();
          this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(allAgents)} }) });
        }, 0);
      }
      close() {}
    };
  `;
}

const parseFirstInt = (text) => {
  const m = String(text ?? "").match(/(\d+)/);
  return m ? Number(m[1]) : NaN;
};

async function maybeShot(page, name) {
  if (!SHOT_DIR) return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOT_DIR, name), fullPage: false });
}

test("idea-4469 D3: Decide renders the server's slot lineage and all remaining open cards", { skip, timeout: 120_000 }, async (t) => {
  const state = makeState();
  state.chatAsks = [];
  const postedAt = Date.UTC(2026, 11, 30, 18);
  const pushes = [8, 15, 22, 25].map((tips, index, lineage) => ({
    ...state.decisions[0], id: `push-${tips}`, ask: `Push ${tips} tips?`, lean: "Push", alts: [],
    sourceRef: undefined, slot: "push-ask", ts: postedAt + index * 60_000,
    slotUpdate: index ? { previousText: `Push ${lineage[index - 1]} tips?`, count: index + 1 } : undefined,
  }));
  // Model the server's straight same-slot chain. The feed omits closed cards, and count includes the current card.
  state.decisions = [pushes[0]];
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const url = `${baseUrl}/?calm=1&team=alpha&view=decisions`;
    const routeHandlers = makeRoutes(state);
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: rosterInit("v2"), routeHandlers, url,
    });
    const desk = page.getByTestId("boring-decision-desk");
    const askCards = desk.locator('article[data-ask-id]');
    const cardFor = (item) => desk.locator(`[data-ask-id="${item.id}"]`);
    const refresh = desk.getByTestId("boring-decision-refresh");
    await cardFor(pushes[0]).waitFor({ timeout: 10_000 });
    assert.equal(await cardFor(pushes[0]).getByTestId("decision-slot-update").count(), 0);
    for (const [index, item] of pushes.slice(1).entries()) {
      state.decisions = [item];
      await refresh.click();
      const card = cardFor(item);
      await card.waitFor();
      const update = card.getByTestId("decision-slot-update");
      assert.match(await update.textContent({ timeout: 2500 }), new RegExp(`updated ${index + 1}×`));
      assert.equal(await askCards.count(), 1);
      assert.equal(parseFirstInt(await desk.getByTestId("one-decide-count").innerText()), 1);
      assert.equal(parseFirstInt(await page.getByTestId("shell-v2-decide-open").innerText()), 1);
    }
    const live = pushes.at(-1);
    const update = cardFor(live).getByTestId("decision-slot-update");
    assert.match(await update.textContent(), /Was: Push 22 tips\? · updated 3× · 1:03 PM ET/);
    assert.equal(await update.locator("time").getAttribute("datetime"), new Date(live.ts).toISOString());
    await page.setViewportSize({ width: 1440, height: 900 });
    await maybeShot(page, "decision-slot-1440.png");

    const phone = await openPage({
      contextOptions: { viewport: { width: 412, height: 844 }, isMobile: true, hasTouch: true },
      initScript: rosterInit("v2"), routeHandlers, url: `${baseUrl}/?calm=1&team=alpha&focus=needs-you`,
    });
    const phoneUpdate = phone.page.getByTestId("decision-slot-update");
    await phoneUpdate.waitFor();
    await maybeShot(phone.page, "decision-slot-412.png");
    const cdp = await phone.page.context().newCDPSession(phone.page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 20, left: 12, right: 12, bottom: 24 } });
    await phone.page.setViewportSize({ width: 320, height: 700 });
    live.slotUpdate = { ...live.slotUpdate, previousText: "A".repeat(300) };
    await phone.page.reload();
    await phoneUpdate.waitFor();
    assert.ok(await phoneUpdate.evaluate(el => {
      const bounds = el.getBoundingClientRect();
      const time = el.querySelector("time").getBoundingClientRect();
      return document.documentElement.scrollWidth <= innerWidth && bounds.left >= 12 && bounds.right <= innerWidth - 12 && time.right <= bounds.right;
    }), "the slot line and timestamp fit within phone insets with long previous text");

    const stillOpen = { ...pushes[0], id: "same-slot-open", ask: "Push the audio tips separately?" };
    const independent = { ...pushes[0], id: "independent-open", ask: "Run the smoke check?", slot: undefined };
    // The rebuilt backend can close an explicit --replaces without returning history.
    const explicitReplacement = {
      ...independent, id: "explicit-replacement", ask: "Run browser checks on both themes?",
      ts: postedAt + 4 * 60_000,
    };
    state.decisions = [live, stillOpen, independent, explicitReplacement];
    await refresh.click();
    await cardFor(stillOpen).waitFor();
    await cardFor(independent).waitFor();
    await cardFor(explicitReplacement).waitFor();
    const explicitUpdate = cardFor(explicitReplacement).getByTestId("decision-slot-update");
    assert.equal(await explicitUpdate.count(), 0);
    assert.equal(await askCards.count(), 4);
    assert.equal(parseFirstInt(await desk.getByTestId("one-decide-count").innerText()), 4);
    assert.equal(parseFirstInt(await page.getByTestId("shell-v2-decide-open").innerText()), 4);
    assert.equal(await desk.getByTestId("decision-slot-update").count(), 1);

    // Synthetic compatibility case: if a DTO supplies history without a slot, the client can still show it.
    state.decisions = [live, stillOpen, independent, {
      ...explicitReplacement, slotUpdate: { previousText: "Run browser checks in dark mode?", count: 2 },
    }];
    await refresh.click();
    assert.match(await explicitUpdate.textContent(), /Was: Run browser checks in dark mode\? · updated 1× · 1:04 PM ET/);
    assert.equal(await desk.getByTestId("decision-slot-update").count(), 2);
  });
});

test("idea-3549/3561: Shell v2 direct Decide open shows all server chat asks with 0 transcript fetches, dedupes mirror, agrees on all badges, and answers to asking chat", { skip, timeout: 120_000 }, async (t) => {
  const state = makeState();
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: rosterInit("v2"),
      routeHandlers: makeRoutes(state),
      url: `${baseUrl}/?calm=1&team=alpha&view=decisions`,
    });

    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await page.getByTestId("decide-chat-asks").getByText("Ship worker patch?").waitFor({ timeout: 10_000 });
    await page.getByTestId("decide-chat-asks").getByText("Which icon style?").waitFor({ timeout: 10_000 });
    await page.getByTestId("decide-chat-asks").getByText("Freeze beta layout?").waitFor({ timeout: 10_000 });
    await page.waitForTimeout(300);

    // Zero transcript fetches for worker/Buddy/non-hub-lead chats; only the visible right-rail Overlord drawer may fetch its own timeline.
    const nonDrawerHits = state.timelineHits.filter((url) => !url.includes(`/runner/agents/${overlord.id}/timeline`));
    assert.deepEqual(nonDrawerHits, [], `unexpected transcript fetches: ${nonDrawerHits.join(", ")}`);
    assert.ok(state.timelineHits.length <= 1, `expected at most 1 right-rail Overlord timeline fetch, got ${state.timelineHits.join(", ")}`);

    // Mirrored ask shown once (logged decision wins), plus 3 unlogged chat asks = 4 total.
    assert.equal(await page.locator('[data-testid^="decide-chat-ask-"]').count(), 3, "3 unlogged chat asks (mirror suppressed)");
    const pageCount = parseFirstInt(await page.getByTestId("one-decide-count").innerText());
    const headerCount = parseFirstInt(await page.getByTestId("shell-v2-decide-open").innerText());
    const navCount = parseFirstInt(await page.getByTestId("boring-decisions-nav-count").innerText());
    const railCount = parseFirstInt(await page.getByTestId("shell-v2-rail-decide").innerText());
    assert.equal(pageCount, 4);
    assert.equal(headerCount, 4);
    assert.equal(navCount, 4);
    assert.equal(railCount, 4);

    await maybeShot(page, "desktop-shellv2-decide.png");

    // Answer the worker's chat ask directly from Decide -> hits rn-worker-srv/input and decrements counts to 3.
    const workerCard = page.getByTestId("decide-chat-ask-decision-p:alpha:*:feat:w1");
    await workerCard.getByRole("button", { name: /Merge worker patch/i }).click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="decide-chat-ask-decision-p:alpha:*:feat:w1"]'), null, { timeout: 10_000 });
    await page.waitForTimeout(250);
    assert.equal(state.inputsSent.length, 1);
    assert.equal(state.inputsSent[0].agentId, worker.id);
    assert.match(state.inputsSent[0].body.text, /Approved: Merge worker patch/);
    assert.equal(parseFirstInt(await page.getByTestId("one-decide-count").innerText()), 3);
    assert.equal(parseFirstInt(await page.getByTestId("shell-v2-decide-open").innerText()), 3);
  });
});

test("idea-3561: Classic top-bar badge includes server chat asks and matches Decide page", { skip, timeout: 120_000 }, async (t) => {
  const state = makeState();
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: rosterInit("classic"),
      routeHandlers: makeRoutes(state),
      url: `${baseUrl}/?calm=1&team=alpha&view=decisions`,
    });

    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await page.getByTestId("decide-chat-asks").getByText("Ship worker patch?").waitFor({ timeout: 10_000 });
    await page.waitForTimeout(250);

    assert.equal(state.timelineHits.length, 0, "Classic mode makes 0 transcript fetches");
    const pageCount = parseFirstInt(await page.getByTestId("one-decide-count").innerText());
    const navCount = parseFirstInt(await page.getByTestId("boring-decisions-nav").innerText());
    const meta = (await page.locator('[data-testid="boring-decision-feed"] .boring-decision-section-meta').first().innerText()).trim();
    const squadCount = (await page.getByTestId("boring-decision-squad-alpha").locator(".boring-decision-squad-count").innerText()).trim();
    assert.equal(pageCount, 4);
    assert.equal(navCount, 4, "Classic top-bar badge must equal Decide page count (4)");
    assert.match(meta, /4 asks · 1 logged, 3 from chat/, `feed meta must not say 'shown'/'in chat' when chat asks are listed (got: ${meta})`);
    assert.match(squadCount, /1 decision here \(3 total: 2 from chat\)/, `per-squad label must say 'from chat' (got: ${squadCount})`);
    await maybeShot(page, "desktop-classic-decide.png");
  });
});

test("idea-3549/3561: phone width renders all server chat asks with matching count", { skip, timeout: 120_000 }, async (t) => {
  const state = makeState();
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: rosterInit("v2"),
      routeHandlers: makeRoutes(state),
      url: `${baseUrl}/?calm=1&team=alpha&view=decisions`,
    });

    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await page.getByTestId("decide-chat-asks").getByText("Ship worker patch?").waitFor({ timeout: 10_000 });
    await page.waitForTimeout(250);
    assert.equal(state.timelineHits.length, 0);
    assert.equal(parseFirstInt(await page.getByTestId("one-decide-count").innerText()), 4);
    await maybeShot(page, "phone-decide.png");
  });
});

test("Solid274 L3: chatAsksOk=false shows em-dash on header, menu badge, tab title, Home total and project rows in Shell v2 at 1440", { skip, timeout: 120_000 }, async (t) => {
  const state = makeState();
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: rosterInit("v2"),
      routeHandlers: makeRoutes(state, { chatAsksOk: false }),
      url: `${baseUrl}/?calm=1&team=alpha&view=decisions`,
    });

    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => document.title.includes("(—)"), null, { timeout: 10_000 });

    assert.match(await page.getByTestId("shell-v2-decide-open").innerText(), /—/, "header Decide button must show —");
    assert.equal(await page.getByTestId("shell-v2-decide-open").getAttribute("aria-label"), "Decide, count unknown");
    assert.match(await page.getByTestId("boring-decisions-nav-count").innerText(), /—/, "menu/nav Decide badge must show —");
    assert.equal(await page.getByTestId("boring-decisions-nav-count").getAttribute("data-tone"), "unknown");
    assert.match(await page.getByTestId("shell-v2-rail-decide").innerText(), /—/, "rail Decide badge must show —");
    assert.match(await page.locator('[data-rail-project="alpha"]').getAttribute("aria-label") ?? "", /^Alpha, count unknown/);
    assert.match(await page.getByTestId("one-decide-count").innerText(), /Status unknown/, "Decide heading must show unknown");
    assert.match(await page.getByTestId("boring-decision-incomplete").innerText(), /Can't check everything right now\. The questions below may be incomplete\./);
    const hitsBeforeRefresh = state.decisionsHits ?? 0;
    await page.getByTestId("boring-decision-incomplete-refresh").click();
    await page.waitForTimeout(250);
    assert.ok((state.decisionsHits ?? 0) > hitsBeforeRefresh, "Refresh button on incomplete banner must re-fetch /decisions");
    assert.equal(await page.title(), "(—) VibeSquad", "tab title must show (—)");

    // Open Home in Shell v2 (same session): check menu/rail badge, tab title, and project rows.
    await page.goto(`${baseUrl}/?calm=1&view=home`);
    await page.getByTestId("boring-home-view").waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => document.title.includes("(—)"), null, { timeout: 10_000 });

    assert.match(await page.getByTestId("boring-decisions-nav-count").innerText(), /—/, "Home menu/nav badge must show —");
    assert.match(await page.getByTestId("shell-v2-rail-decide").innerText(), /—/, "Home rail badge must show —");
    for (const id of ["alpha", "beta"]) {
      const rowText = (await page.getByTestId(`home-needs-count-${id}`).innerText()).trim();
      assert.equal(rowText, "Count unavailable", `Home project row for ${id} must show Count unavailable (got: ${rowText})`);
      assert.match(await page.getByTestId(`home-needs-count-${id}`).getAttribute("aria-label") ?? "", /Can't check what needs you in /);
      assert.doesNotMatch(rowText, /\d/, `Home project row for ${id} must not show a numeric count (got: ${rowText})`);
    }
    assert.equal(await page.title(), "(—) VibeSquad", "Home tab title must show (—)");

    // Default Home skin (mockLayout) also shows — on the Home KPI total and Count unavailable on every project row.
    const { page: mockPage } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: rosterInit("v2", "final-mock"),
      routeHandlers: makeRoutes(state, { chatAsksOk: false }),
      url: `${baseUrl}/?calm=1&view=home`,
    });
    await mockPage.getByTestId("home-kpi-decide").waitFor({ timeout: 10_000 });
    await mockPage.waitForFunction(() => document.title.includes("(—)"), null, { timeout: 10_000 });
    assert.match(await mockPage.getByTestId("home-kpi-decide").innerText(), /—/, "default Home KPI total must show —");
    assert.equal(await mockPage.getByTestId("home-kpi-decide").getAttribute("data-tone"), "unknown");
    for (const id of ["alpha", "beta"]) {
      const rowText = (await mockPage.getByTestId(`home-needs-count-${id}`).innerText()).trim();
      assert.equal(rowText, "Count unavailable", `default Home project row for ${id} must show Count unavailable (got: ${rowText})`);
      assert.match(await mockPage.getByTestId(`home-needs-count-${id}`).getAttribute("aria-label") ?? "", /Can't check what needs you in /);
      assert.doesNotMatch(rowText, /\d/, `default Home project row for ${id} must not show a numeric count (got: ${rowText})`);
    }
    assert.equal(await mockPage.title(), "(—) VibeSquad", "default Home tab title must show (—)");
  });
});

test("Solid274 L3: chatAsksOk=false shows em-dash on tab badge, tab title, Home total and project rows in Shell v2 at 390", { skip, timeout: 120_000 }, async (t) => {
  const state = makeState();
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: rosterInit("v2"),
      routeHandlers: makeRoutes(state, { chatAsksOk: false }),
      url: `${baseUrl}/?calm=1&team=alpha&view=decisions`,
    });

    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => document.title.includes("(—)"), null, { timeout: 10_000 });

    assert.match(await page.locator("#shell-v2-phone-tab-needs").innerText(), /—/, "phone Needs you tab badge must show —");
    assert.equal(await page.locator("#shell-v2-phone-tab-needs").getAttribute("aria-label"), "Needs you, count unknown");
    assert.match(await page.getByTestId("one-decide-count").innerText(), /Status unknown/, "phone Decide heading must show unknown");
    assert.equal(await page.title(), "(—) VibeSquad", "phone tab title must show (—)");

    await page.locator("#shell-v2-phone-tab-home").click();
    await page.getByTestId("phone-home").waitFor({ timeout: 10_000 });

    const kpiText = (await page.getByTestId("phone-home-kpi-decide").innerText()).trim();
    assert.match(kpiText, /—/, `phone Home total KPI must show — (got: ${kpiText})`);
    assert.equal(await page.getByTestId("phone-home-kpi-decide").getAttribute("data-tone"), "unknown");
    const projectNeeds = page.getByTestId("phone-home-project-needs");
    const count = await projectNeeds.count();
    assert.equal(count, 2, "expected Alpha and Beta rows on phone Home");
    for (let i = 0; i < count; i++) {
      const txt = (await projectNeeds.nth(i).innerText()).trim();
      assert.equal(txt, "Count unavailable", `phone Home project row ${i} must show Count unavailable (got: ${txt})`);
      assert.match(await projectNeeds.nth(i).getAttribute("aria-label") ?? "", /Can't check what needs you in /);
      assert.doesNotMatch(txt, /\d/, `phone Home project row ${i} must not show a numeric count (got: ${txt})`);
    }
    assert.equal(await page.title(), "(—) VibeSquad", "phone Home tab title must show (—)");
  });
});

test("Solid288 1b/12: chatAsksUnreadable shows '4+' with known asks, grey dash with 0 known, and plural banner on Decide", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const partialState = makeState();
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: rosterInit("v2"),
      routeHandlers: makeRoutes(partialState, { chatAsksOk: true, chatAsksUnreadable: 1 }),
      url: `${baseUrl}/?calm=1&team=alpha&view=decisions`,
    });
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => document.title.includes("(4+)"), null, { timeout: 10_000 });
    assert.match(await page.getByTestId("shell-v2-decide-open").innerText(), /4\+/);
    assert.match(await page.getByTestId("boring-decisions-nav-count").innerText(), /4\+/);
    assert.match(await page.getByTestId("shell-v2-rail-decide").innerText(), /4\+/);
    assert.match(await page.getByTestId("boring-decision-unreadable").innerText(), /1 chat could not be read, so there may be more\./);
    assert.equal(await page.title(), "(4+) VibeSquad");

    const hitsBefore = partialState.decisionsHits ?? 0;
    await page.getByTestId("boring-decision-unreadable-refresh").click();
    await page.waitForTimeout(250);
    assert.ok((partialState.decisionsHits ?? 0) > hitsBefore, "Refresh button on unreadable banner must re-fetch /decisions");

    const zeroState = { decisions: [], chatAsks: [], timelineHits: [], inputsSent: [], decisionsHits: 0 };
    const { page: zeroPage } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: rosterInit("v2"),
      routeHandlers: makeRoutes(zeroState, { chatAsksOk: true, chatAsksUnreadable: 2 }),
      url: `${baseUrl}/?calm=1&team=alpha&view=decisions`,
    });
    await zeroPage.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await zeroPage.waitForFunction(() => document.title.includes("(—)"), null, { timeout: 10_000 });
    assert.match(await zeroPage.getByTestId("shell-v2-decide-open").innerText(), /—/);
    assert.doesNotMatch(await zeroPage.getByTestId("shell-v2-decide-open").innerText(), /0/);
    assert.match(await zeroPage.getByTestId("boring-decisions-nav-count").innerText(), /—/);
    assert.equal(await zeroPage.getByTestId("boring-decisions-nav-count").getAttribute("data-tone"), "unknown");
    assert.match(await zeroPage.getByTestId("boring-decision-unreadable").innerText(), /2 chats could not be read, so there may be more\./);
  });
});
