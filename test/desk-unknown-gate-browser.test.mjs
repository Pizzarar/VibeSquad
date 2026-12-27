import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// @desk-redesign desk99: ONE liveness gate (liveness() in src/workingSignalLogic.ts, UnknownNote in src/WorkingSignal.tsx).
// Guard: with the scheduler down, or the runner link none/down, no surface claims emptiness, a zero count or activity;
// unknown copy is amber, never green/teal; a healthy state shows no amber and keeps its real counts.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const SHOTS = process.env.UNKNOWN_GATE_SHOTS || "";
const agent = { id: "rn-overlord", title: "Overlord", status: "idle", provider: "codex", cwd: "/workspace/project", labels: { team: "vibesquad", lane: "hub", role: "lead" } };
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "desk", name: "Desk" }] }];
const WORK = [
  { workId: "w1", project: "vibesquad", lane: "desk", state: "active", nextAction: "Build page layout" },
  { workId: "w2", project: "vibesquad", lane: "hub", state: "ready", nextAction: "Wire the footer" },
  // Promise cards (done + blocked) so the Built %, Cards done/accepted and "N of M shipped" paths render.
  { workId: "w3", project: "vibesquad", lane: "desk", state: "done", nextAction: "Ship the header", promiseRef: "p3" },
  { workId: "w4", project: "vibesquad", lane: "desk", state: "blocked", nextAction: "Fix the rail", promiseRef: "p4" },
];
const ask = n => ({ id: `ny-00000000000000000${n}`, kind: "yesno", ask: `Ask number ${n}: ship the change?`, squad: "vibesquad", lane: "hub", lean: "Yes", ts: Date.now() - n * 60000, structured: true });

// The claim words the owner never wants to see about scheduler/runner state while it is unknown.
// Non-zero counts too ("3 blocked", "2 of 5 shipped", "Built 40%", "2/5 done"): they pass only with a "last known" qualifier (see claims()).
const CLAIM = /\b0\b|No active|Nothing active|none queued|is empty|Idle\b|Ready\b|Building|building|\b[1-9]\d* (?:blocked|active|coming|open|hits?|shipped|done)\b|\b\d+ of \d+ shipped|Built\s*\d+%|\b\d+\/\d+\b/i;
// Allowlist (explicit): text that is NOT a scheduler/runner claim.
//  - Needs-you asks counts (decisions API, not the scheduler): the header chip and the rail's Needs you section.
//  - The Keep-building overnight switch (a setting named "Keep building", fed by /leave, not the scheduler).
//  - Colour legends (Timeline Building/Blocked/Coming key) name states, they count nothing.
//  - Station frame "Live"/"Concept" badges and the Retry buttons.
const ALLOW = [
  '[data-testid="shell-v2-needs-chip"]', '[data-testid^="shell-v2-needs"]', '.shell-v2-right-stack', '.shell-v2-right-toggle',
  '[data-testid^="shell-v2-keep-building"]', '.tb-legend', '.tl-map-foot',
  // Section headings name a section ("Active / Ready"); they are not a claim, the count beside them is gated.
  'h2',
  // Phone Home needs-you counts (decisions API, not the scheduler).
  '[data-testid="phone-home-kpi-decide"]', '[data-testid="phone-home-project-needs"]',
  // Usage station inbox counts come from the inbox API, not the scheduler.
  '.usage-inbox-count',
];

const CONDITIONS = [
  { name: "scheduler up, link none", sched: "up", link: "none" },
  { name: "scheduler up, link down", sched: "up", link: "disconnected" },
  { name: "scheduler down, link up", sched: "down", link: "connected" },
];
const HEALTHY = { name: "healthy", sched: "up", link: "connected" };

async function visit(t, { sched, link, width, height, asks = 0, url = "/?team=vibesquad&focus=1", wait = "shell-v2-build-timeline", shot = "", extraInit = "", work = WORK, refocus = false }, body) {
  let flakyFail = false;
  const items = Array.from({ length: asks }, (_, i) => ask(i + 1));
  const events = link === "none" ? [] : [{ kind: link }];
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width, height }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.timeline.view.v2","board");localStorage.setItem("vs.timeline.promiseView.v2","board");${extraInit}
        window.EventSource = class { constructor(){ setTimeout(()=>{this.onopen(); ${JSON.stringify(events)}.forEach(e => this.onmessage({data:JSON.stringify(e)})); this.onmessage({data:JSON.stringify({kind:"roster",agents:[${JSON.stringify(agent)}]})});},0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", r => r.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
        ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
        ["**/__vibesquad/scheduler/status", r => sched === "down" || (sched === "flaky" && flakyFail) ? r.fulfill({ status: sched === "flaky" ? 503 : 500, json: { error: "down" } }) : r.fulfill({ json: { projects: { vibesquad: { waveNumber: 1 } }, work, promises: [{ project: "vibesquad", proposalId: "p1", lane: "desk", title: "Ship the header", workIds: [] }] } })],
        [/\/__vibesquad\/leave(?:\?|$)/, r => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/decisions", r => r.fulfill({ json: { items } })],
        ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: { ok: true, items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
      url: baseUrl + url,
    });
    if (wait) await page.getByTestId(wait).waitFor();
    await page.waitForTimeout(2200);
    // "flaky": the first read succeeds (retained rows), a focus refresh then fails with 503 while the runner link stays up.
    if (sched === "flaky") { flakyFail = true; await page.evaluate(() => window.dispatchEvent(new Event("focus"))); await page.waitForTimeout(1500); }
    await body(page);
    if (shot) await page.screenshot({ path: shot });
  });
}

// Visible text outside data-unknown and the allowlist that matches the claim regex.
const claims = (page) => page.evaluate(({ re, flags, allow }) => {
  const rx = new RegExp(re, flags);
  const out = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const el = n.parentElement;
    const text = (n.nodeValue || "").trim();
    if (!el || !text || !rx.test(text)) continue;
    if (/last known/i.test(text)) continue;
    if (["SCRIPT", "STYLE", "NOSCRIPT"].includes(el.tagName)) continue;
    const box = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (!box.width || !box.height || cs.visibility === "hidden" || cs.display === "none") continue;
    if (el.closest("[data-unknown]") || el.closest("[aria-hidden='true']")) continue;
    if (allow.some(sel => el.closest(sel))) continue;
    out.push(`${el.tagName.toLowerCase()}${el.className && typeof el.className === "string" ? "." + el.className.split(" ")[0] : ""}: ${text}`);
  }
  return out;
}, { re: CLAIM.source, flags: CLAIM.flags, allow: ALLOW });

// Green/teal (hue 80-200, saturated) or amber (hue 25-55) among elements with a status role and their descendants.
const statusColours = (page) => page.evaluate(() => {
  const c = document.createElement("canvas"); c.width = c.height = 1;
  const x = c.getContext("2d", { willReadFrequently: true });
  const rgba = css => { x.clearRect(0, 0, 1, 1); x.fillStyle = "#000"; x.fillStyle = css; x.fillRect(0, 0, 1, 1); return Array.from(x.getImageData(0, 0, 1, 1).data); };
  const hue = ([r, g, b]) => { const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn; if (!d) return [0, 0];
    const h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; return [((h * 60) + 360) % 360, d / (mx || 1)]; };
  const found = { green: [], amber: [] };
  const seen = new Set();
  for (const root of document.querySelectorAll('[role="status"], [data-testid*="status"], [data-testid="shell-v2-build-presence"]')) {
    for (const el of [root, ...root.querySelectorAll("*")]) {
      if (seen.has(el)) continue; seen.add(el);
      const box = el.getBoundingClientRect(); if (!box.width || !box.height) continue;
      const cs = getComputedStyle(el);
      for (const prop of ["color", "backgroundColor", "borderTopColor"]) {
        if (prop === "color" && !(el.textContent || "").trim()) continue;
        if (prop === "borderTopColor" && parseFloat(cs.borderTopWidth) === 0) continue;
        const [r, g, b, a] = rgba(cs[prop]); if (a < 40) continue;
        const [h, s] = hue([r, g, b]); if (s < 0.25) continue;
        const label = `${el.tagName.toLowerCase()}[${(el.getAttribute("data-testid") || el.className || "").toString().slice(0, 40)}].${prop}=${r},${g},${b}`;
        if (h >= 80 && h <= 200) found.green.push(label); else if (h >= 25 && h <= 55) found.amber.push(label);
      }
    }
  }
  return found;
});

const SURFACES = [
  { id: "1440-cockpit", width: 1440, height: 900, url: "/?team=vibesquad&focus=1", wait: "shell-v2-build-timeline" },
  { id: "1024-cockpit", width: 1024, height: 800, url: "/?team=vibesquad&focus=1", wait: "shell-v2-build-timeline" },
  { id: "1440-timeline", width: 1440, height: 900, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline", wait: "timeline-board" },
  { id: "1024-timeline", width: 1024, height: 800, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline", wait: "timeline-board" },
  // The Usage station (the Promise track column that sat beside it went 12-22, idea-3140).
  { id: "1440-usage", width: 1440, height: 900, url: "/?team=vibesquad&focus=1&agent=station%3Ausage", wait: "shell-v2-station-panel" },
  { id: "390-phone", width: 390, height: 844, url: "/?team=vibesquad&focus=1", wait: "" },
];

for (const cond of CONDITIONS) {
  for (const s of SURFACES) {
    test(`unknown gate: ${cond.name} @ ${s.id}: no emptiness/zero/activity claim, no green or teal status`, { skip }, async t => {
      await visit(t, { ...cond, ...s, asks: cond.link === "none" ? 2 : 0,
        shot: SHOTS ? `${SHOTS}/${s.id}-${cond.sched}-${cond.link}.png` : "" }, async page => {
        const bad = await claims(page);
        assert.deepEqual(bad, [], `claim text outside data-unknown:\n${bad.join("\n")}`);
        const colours = await statusColours(page);
        assert.deepEqual(colours.green, [], `status elements are green/teal while unknown:\n${colours.green.join("\n")}`);
        if (s.width >= 1024) assert.ok(await page.locator("[data-unknown]").count() > 0, "the unknown state is rendered, not silently empty");
      });
    });
  }
}

for (const s of SURFACES) {
  test(`unknown gate: healthy @ ${s.id}: no amber, no unknown copy, real counts`, { skip }, async t => {
    await visit(t, { ...HEALTHY, ...s, asks: 0, shot: SHOTS ? `${SHOTS}/${s.id}-healthy.png` : "" }, async page => {
      assert.equal(await page.locator("[data-unknown]").count(), 0, "no data-unknown element when healthy");
      assert.doesNotMatch(await page.locator("body").innerText(), /Status unknown|last known|Runner status unknown|Runner offline|Reconnecting/i);
      const colours = await statusColours(page);
      assert.deepEqual(colours.amber, [], `amber status colour while healthy:\n${colours.amber.join("\n")}`);
      if (s.id.endsWith("cockpit") && s.width >= 1024) {
        assert.equal((await page.getByTestId("shell-v2-build-slices-count").innerText()).trim(), "2", "real Active/Ready count");
        const hold = page.getByTestId("shell-v2-hold-all");
        if (await hold.count()) {
          // Hold is neutral unless a hold is in force (m4): its border/text must not be amber when healthy.
          const amber = await hold.evaluate(el => { const c = document.createElement("canvas"); c.width = c.height = 1; const x = c.getContext("2d");
            return ["color", "borderTopColor"].map(p => { x.clearRect(0, 0, 1, 1); x.fillStyle = getComputedStyle(el)[p]; x.fillRect(0, 0, 1, 1); const [r, g, b] = x.getImageData(0, 0, 1, 1).data; return r > g + 20 && g > b + 40; }).some(Boolean); });
          assert.equal(amber, false, "Hold is amber while nothing is held");
        }
      }
      if (s.id.endsWith("timeline")) {
        const board = page.getByTestId("timeline-board");
        assert.equal(await board.locator(".tb-tile[data-unknown]").count(), 0);
        assert.match(await board.locator('.tb-tile[data-bucket="blocked"]').innerText(), /blocked agents/);
        assert.match(await board.locator('.tb-tile[data-bucket="active"] b').innerText(), /^\d+$/);
      }
    });
  });
}

// desk105: Waves view, blocked tile colour, build-flow node labels and the selected-card label under unknown.
const hueOf = css => { const m = css.match(/[\d.]+/g).map(Number); const [r, g, b] = m; const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn; if (!d) return [0, 0];
  const h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; return [((h * 60) + 360) % 360, d / mx]; };
const WAVES = 'localStorage.setItem("vs.timeline.view.v2","waves");localStorage.setItem("vs.timeline.promiseView.v2","waves");';
for (const cond of CONDITIONS) {
  test(`unknown gate: ${cond.name}: Waves view pulse and selected card say unknown, never Nothing building or plain Blocked`, { skip }, async t => {
    await visit(t, { ...cond, width: 1440, height: 900, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline", wait: "shell-v2-timeline", extraInit: WAVES }, async page => {
      const pulse = page.locator(".tl-build-pulse");
      await pulse.waitFor();
      assert.match(await pulse.innerText(), /unknown|offline/i);
      assert.doesNotMatch(await pulse.innerText() + await pulse.getAttribute("aria-label") + await pulse.getAttribute("title"), /Nothing building|lanes idle|quiet/i);
      assert.doesNotMatch(await page.locator(".tl-project-summary").innerText(), /counts last known/);
      const card = page.locator("[data-timeline-card][data-blocked]").first();
      if (!await card.count()) { assert.equal(cond.sched, "down", "cards exist whenever the scheduler is up"); return; } // scheduler down: the scheduler feed is empty, so no cards render and there is nothing to select; the unknown assertions below need cards
      await card.click();
      assert.match(await page.locator(".tl-inspector-head span").first().innerText(), /Blocked · last known/);
      assert.match(await card.getAttribute("aria-label"), /Blocked · last known/);
      for (const label of await page.locator(".tl-space-activity").allInnerTexts()) assert.doesNotMatch(label, /^(Idle|\d+ building|Working)$/, "row activity is a scheduler claim");
    });
  });
  test(`unknown gate: ${cond.name}: non-blocked active card and waves card label never say Building`, { skip }, async t => {
    await visit(t, { ...cond, width: 1440, height: 900, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline", wait: "shell-v2-timeline", extraInit: WAVES }, async page => {
      const card = page.locator("[data-timeline-card]:not([data-blocked])", { hasText: "Build page layout" }).first();
      if (!await card.count()) { assert.equal(cond.sched, "down", "cards exist whenever the scheduler is up"); return; } // scheduler down: no cards
      assert.doesNotMatch(await card.getAttribute("aria-label"), /building/i, "card aria-label");
      assert.match(await card.getAttribute("aria-label"), /last known|status unknown/i);
      await card.click();
      assert.doesNotMatch(await page.locator(".tl-summary").first().innerText(), /\bis building\b/i, "selected summary");
      assert.match(await page.locator(".tl-summary").first().innerText(), /last known/i);
      assert.doesNotMatch(await page.locator(".tl-inspector-head span").first().innerText(), /^Building$/, "inspector header");
      for (const small of await page.locator(".tl-related small").allInnerTexts()) assert.doesNotMatch(small, /^(Building|Held|Queued for build)$/i, "waves related-card label");
    });
  });
  test(`unknown gate: ${cond.name}: a selected Waves card shows the UnknownNote, never 'can be built on its own' or 'Nothing is waiting'`, { skip }, async t => {
    await visit(t, { ...cond, width: 1440, height: 900, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline", wait: "shell-v2-timeline", extraInit: WAVES }, async page => {
      const cards = page.locator("[data-timeline-card]");
      const count = await cards.count();
      if (!count) { assert.equal(cond.sched, "down", "cards exist whenever the scheduler is up"); return; } // scheduler down: the scheduler feed is empty, so no cards render and there is nothing to select; the unknown assertions below need cards
      let notes = 0;
      for (let i = 0; i < count; i += 1) {
        await cards.nth(i).click();
        const inspector = page.locator(".tl-inspector-body");
        const text = await inspector.innerText();
        assert.doesNotMatch(text, /Nothing\. It can be built on its own\./, `card ${i} waits-on empty claim`);
        assert.doesNotMatch(text, /Nothing is waiting on this\./, `card ${i} unblocks empty claim`);
        notes += await inspector.locator(".tl-related [data-unknown='true']").count();
      }
      assert.ok(notes > 0, "at least one selected card has an empty Waits on / Unblocks section that renders the UnknownNote");
    });
  });
  test(`unknown gate: ${cond.name}: Nothing is blocked is not claimed`, { skip }, async t => {
    await visit(t, { ...cond, width: 1440, height: 900, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline", wait: "shell-v2-timeline", extraInit: WAVES }, async page => {
      assert.doesNotMatch(await page.locator(".tl-inspector-body").innerText(), /Nothing is blocked/);
    });
  });
  test(`unknown gate: ${cond.name}: blocked tile is amber, not coral`, { skip }, async t => {
    await visit(t, { ...cond, width: 1440, height: 900, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline", wait: "timeline-board" }, async page => {
      const tile = page.locator('.tb-tile[data-bucket="blocked"]');
      const cs = await tile.evaluate(el => { const c = getComputedStyle(el); return { color: c.color, border: c.borderTopColor, unknown: el.hasAttribute("data-unknown") }; });
      assert.ok(cs.unknown, "blocked tile is marked unknown");
      const [h, sat] = hueOf(cs.border);
      assert.ok(h >= 25 && h <= 55 && sat > 0.25, `blocked tile border is amber, got ${cs.border}`);
    });
  });
  test(`unknown gate: ${cond.name}: build-flow nodes carry no raw scheduler label`, { skip }, async t => {
    await visit(t, { ...cond, width: 1440, height: 900 }, async page => {
      const nodes = page.locator(".shell-v2-build-flow li");
      const n = await nodes.count();
      if (n === 0) { // scheduler down: no slices, the flow itself says unknown
        assert.match(await page.locator(".shell-v2-build-flow-empty").innerText(), /status unknown/i);
        return;
      }
      let withState = 0;
      for (let i = 0; i < n; i++) {
        const text = await nodes.nth(i).innerText();
        if (/status unknown|last known/i.test(text)) withState += 1;
        if (/\b(building|queued|ready|gated|held|parked)\b/i.test(text)) assert.match(text, /status unknown|last known/i, `node ${i} shows a raw state: ${text}`);
      }
      assert.ok(withState > 0, "at least one node carries a status-unknown / last-known word");
    });
  });
}
test("unknown gate: healthy: Waves view keeps the plain Blocked label", { skip }, async t => {
  await visit(t, { ...HEALTHY, width: 1440, height: 900, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline", wait: "shell-v2-timeline", extraInit: WAVES }, async page => {
    await page.locator("[data-timeline-card][data-blocked]").first().click();
    assert.equal((await page.locator(".tl-inspector-head span").first().innerText()).trim(), "Blocked");
  });
});

// desk118 (Grok review H1/H2/H3).
test("unknown gate: board rows after a 503 refresh with the link up read last known, not BUILD/no agent running", { skip }, async t => {
  await visit(t, { sched: "flaky", link: "connected", width: 1440, height: 900, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline", wait: "timeline-board" }, async page => {
    const board = page.getByTestId("timeline-board");
    assert.ok(await board.locator(".tb-tile[data-unknown]").count() > 0, "the tiles are unknown after the failed refresh");
    const rows = board.locator(".tb-it:not([data-kind='fin'])");
    const n = await rows.count();
    assert.ok(n > 0, "retained rows are still drawn");
    for (let i = 0; i < n; i++) assert.equal(await rows.nth(i).getAttribute("data-unknown"), "true", `row ${i} is marked unknown`);
    const text = await board.innerText();
    assert.doesNotMatch(text, /no agent running/i, "no live 'no agent running' claim");
    assert.equal(await board.locator('.tb-it[data-kind="run"], .tb-it[data-kind="noagent"], .tb-it[data-kind="rev"]').count(), 0, "no live-kind rows");
    assert.ok(await board.locator(".tb-lane[data-unknown]").count() > 0, "lanes are marked unknown");
    const fin = board.locator(".tb-it[data-kind='fin']");
    assert.ok(await fin.count() > 0, "a finished row is drawn");
    for (let i = 0; i < await fin.count(); i++) {
      assert.equal(await fin.nth(i).getAttribute("data-unknown"), "true", `fin row ${i} is marked unknown`);
      assert.notEqual(await fin.nth(i).evaluate(el => getComputedStyle(el).color), "rgb(95, 227, 192)", `fin row ${i} is not the healthy teal`);
    }
  });
});
test("unknown gate: Ready-only project under unknown lists the last-known Ready row, not 'no active or ready work'", { skip }, async t => {
  const work = [{ workId: "r1", project: "vibesquad", lane: "hub", state: "ready", nextAction: "Wire the footer" }];
  await visit(t, { sched: "up", link: "disconnected", width: 1440, height: 900, work }, async page => {
    const flow = page.locator(".shell-v2-build-flow");
    const text = await flow.innerText();
    assert.match(text, /Wire the footer/, "the Ready row stays listed");
    assert.match(text, /last known: ready/i);
    assert.doesNotMatch(text, /no active or ready|No active, queued/i);
    assert.doesNotMatch(await page.locator('[data-testid="shell-v2-build-timeline"]').innerText(), /no active or ready work/i);
  });
});
test("unknown gate: Usage station with the scheduler down shows no Live badge", { skip }, async t => {
  await visit(t, { sched: "down", link: "connected", width: 1440, height: 900, url: "/?team=vibesquad&focus=1&agent=station%3Ausage", wait: "shell-v2-station-panel" }, async page => {
    assert.equal(await page.locator(".shell-v2-station-badge", { hasText: /^Live$/ }).count(), 0, "no Live badge");
    const note = page.getByTestId("shell-v2-station-unknown");
    assert.ok(await note.isVisible(), "the frame says the state is unknown where Live would sit");
    assert.equal(await note.getAttribute("data-unknown"), "true");
    assert.match(await note.innerText(), /^Status unknown$/);
  });
});
test("unknown gate: Usage station healthy keeps the Live badge", { skip }, async t => {
  await visit(t, { ...HEALTHY, width: 1440, height: 900, url: "/?team=vibesquad&focus=1&agent=station%3Ausage", wait: "shell-v2-station-panel" }, async page => {
    assert.ok(await page.locator(".shell-v2-station-badge", { hasText: /^Live$/ }).count() > 0, "Live badge when healthy");
    assert.equal(await page.getByTestId("shell-v2-station-unknown").count(), 0, "no unknown line when healthy");
  });
});

// residual-sweep: fold (more than 3 active rows), Waves empty column, Ask prefill under unknown.
const MANY = Array.from({ length: 5 }, (_, i) => ({ workId: `m${i}`, project: "vibesquad", lane: "desk", state: "active", nextAction: `Row ${i}` }));
const BOARD = "/?team=vibesquad&focus=1&agent=station%3Atimeline";
test("unknown gate: more than 3 active rows fold, and the fold never says 'no agent running' under unknown", { skip }, async t => {
  await visit(t, { sched: "up", link: "none", width: 1440, height: 900, url: BOARD, wait: "timeline-board", work: MANY }, async page => {
    const fold = page.getByTestId("timeline-board").locator(".tb-fold").first();
    assert.equal(await fold.count(), 1, "the active side folds past 3 rows");
    const text = await fold.innerText();
    assert.match(text, /\+2 more/);
    assert.doesNotMatch(text, /no agent running/i);
  });
});
test("unknown gate: Ask about this prefills last-known wording, never 'no agent confirmed running'", { skip }, async t => {
  await visit(t, { sched: "up", link: "none", width: 1440, height: 900, url: BOARD, wait: "timeline-board", work: MANY }, async page => {
    await page.getByTestId("timeline-board").locator("button.tb-it[data-bucket='active']").first().click();
    await page.getByRole("button", { name: "Ask about this" }).click();
    await page.waitForTimeout(600);
    const drafts = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith("vs.draft:")).map(([, v]) => v));
    const text = drafts.join("\n");
    assert.match(text, /About this Timeline item/, `a draft was staged: ${JSON.stringify(drafts)}`);
    assert.match(text, /last known/);
    assert.doesNotMatch(text, /no agent confirmed running/i);
  });
});
test("unknown gate: healthy fold keeps the 'no agent running' count for rows without an agent", { skip }, async t => {
  await visit(t, { ...HEALTHY, width: 1440, height: 900, url: BOARD, wait: "timeline-board", work: MANY }, async page => {
    assert.match(await page.getByTestId("timeline-board").locator(".tb-fold").first().innerText(), /\+2 more.*no agent running/i);
  });
});
test("unknown gate: Waves empty Shipped column says 'Status unknown' under unknown, 'nothing yet' when healthy", { skip }, async t => {
  await visit(t, { sched: "up", link: "none", width: 1440, height: 900, url: BOARD, wait: "shell-v2-timeline", extraInit: WAVES, work: MANY }, async page => {
    const none = page.locator(".tl-none");
    assert.ok(await none.count() > 0, "an empty Shipped column renders");
    for (const text of await none.allInnerTexts()) assert.doesNotMatch(text, /nothing yet/i);
    assert.match((await none.allInnerTexts()).join(" "), /Status unknown/);
  });
  await visit(t, { ...HEALTHY, width: 1440, height: 900, url: BOARD, wait: "shell-v2-timeline", extraInit: WAVES, work: MANY }, async page => {
    assert.match((await page.locator(".tl-none").allInnerTexts()).join(" "), /nothing yet/i);
  });
});
test("unknown gate: Waves lens counts and fact tiles show a dash, not zero, under unknown", { skip }, async t => {
  await visit(t, { sched: "up", link: "none", width: 1440, height: 900, url: BOARD, wait: "shell-v2-timeline", extraInit: WAVES }, async page => {
    const lens = page.locator(".tl-lens b");
    assert.ok(await lens.count() > 0, "lens counts render");
    for (const text of await lens.allInnerTexts()) assert.equal(text.trim(), "—");
    const heads = page.locator(".tl-column-head small");
    assert.ok(await heads.count() > 0, "Waves column heads render");
    for (const text of await heads.allInnerTexts()) assert.equal(text.trim(), "—", "column head counts are dashes, never 0");
    assert.doesNotMatch(await page.locator(".tl-column-head").nth(1).innerText(), /Wave \d/, "no stale Wave number under unknown");
    const facts = page.locator(".tl-fact");
    assert.ok(await facts.count() > 0, "project fact tiles render");
    for (const fact of await facts.all()) {
      const label = (await fact.locator("span").innerText()).trim();
      if (["Cards", "Shipped", "Built", "Agents building"].includes(label)) assert.equal((await fact.locator("b").innerText()).trim(), "—", `${label} tile is a dash`);
    }
  });
});
