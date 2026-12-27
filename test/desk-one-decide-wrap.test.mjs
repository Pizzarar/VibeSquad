import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();

const REASON_600 = (
  "Error while running validation pass across the workspace: step output did not match the expected snapshot contract for this lane. "
).repeat(5).slice(0, 600).trimEnd().padEnd(600, ".");
assert.equal(REASON_600.length, 600, "REASON_600 fixture must be exactly 600 characters");

const LONG_PATH = `/workspace/projects/vibesquad/worktrees/${"unbroken_nested_directory_segment/".repeat(8)}final_failing_artifact_report.json`;
assert.ok(!/\s/.test(LONG_PATH), "LONG_PATH must contain no whitespace");
assert.ok(LONG_PATH.length > 280, "LONG_PATH must be long enough to force wrapping at 1440px");

const BLOCKED_TITLE_300 = `${"B".repeat(295)}-ENDX`;
assert.equal(BLOCKED_TITLE_300.length, 300, "BLOCKED_TITLE_300 must be exactly 300 characters");
assert.ok(!/\s/.test(BLOCKED_TITLE_300), "BLOCKED_TITLE_300 must contain no whitespace");

const FULL = ".bdd-full-text > p";

const REGISTRY = {
  folders: [],
  teams: [
    {
      id: "alpha",
      name: "Alpha",
      color: "#8b5cf6",
      paths: [],
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "main", name: "Main", code: "mn" },
      ],
    },
  ],
};

const lead = () => ({
  id: "lead-alpha",
  title: "Alpha Lead",
  status: "idle",
  provider: "codex",
  cwd: "/workspace/alpha",
  labels: { team: "alpha", lane: "hub", role: "lead" },
});

const stoppedWorker = (id, reason) => ({
  id,
  title: `Alpha · main · ${id}`,
  status: "error",
  lastError: reason,
  provider: "codex",
  cwd: "/workspace/alpha",
  updatedAt: iso(NOW - 8 * 60_000),
  labels: { team: "alpha", lane: "main", role: "worker" },
});

const waitingWorker = (id, reason) => ({
  id,
  title: `Alpha · main · ${id}`,
  status: "idle",
  provider: "codex",
  cwd: "/workspace/alpha",
  updatedAt: iso(NOW - 5 * 60_000),
  labels: { team: "alpha", lane: "main", role: "worker", "needs-you": "pick", "needs-you-reason": reason },
});

const heldWork = (workId, nextAction, reason) => {
  const heldAt = iso(NOW - 10 * 60_000);
  return {
    workId,
    project: "alpha",
    lane: "main",
    state: "held",
    waveNumber: 1,
    nextAction,
    heldAt,
    updatedAt: heldAt,
    checkpoints: [{ ts: heldAt, actor: "scheduler", summary: reason }],
  };
};

const blockedWork = (workId, nextAction, promiseRef) => ({
  workId,
  project: "alpha",
  lane: "main",
  state: "blocked",
  waveNumber: 1,
  nextAction,
  promiseRef,
  updatedAt: iso(NOW - 4 * 60_000),
});

async function openFixture(t, { width, height, agents, work, decisions = [], skin = "final-mock" }, body) {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?riff=1&calm=1&team=alpha&view=decisions",
      contextOptions: { viewport: { width, height } },
      initScript: `localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.skin",${JSON.stringify(skin)});localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"connected"})}); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})}); },0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", (r) => r.fulfill({ json: REGISTRY })],
        ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/bugs/hits*", (r) => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
        ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({
          json: {
            ok: true,
            projects: { alpha: { currentWave: 1, kickoffCount: 0, held: false } },
            work,
          },
        })],
        ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: decisions } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: [], hasOlder: false } })],
        [/\/runner\/agents\/[^/]+\/input$/, (r) => r.fulfill({ json: { ok: true } })],
      ],
    });
    await body(page);
  });
}

async function checkRow(row, reasonSel, expectedText, label, { isOffscreen }) {
  const m = await row.evaluate((el, { reasonSel, isOffscreen }) => {
    const r = el.querySelector(reasonSel);
    if (!r) return { missing: true };
    const cs = getComputedStyle(r);
    const er = el.getBoundingClientRect();
    const rr = r.getBoundingClientRect();
    const doc = document.documentElement;
    const out = {
      missing: false,
      text: r.textContent ?? "",
      textOverflow: cs.textOverflow,
      whiteSpace: cs.whiteSpace,
      clamp: cs.webkitLineClamp,
      overflowX: cs.overflowX,
      clippedY: r.scrollHeight - r.clientHeight > 1,
      clippedX: r.scrollWidth - r.clientWidth > 1,
      reasonRight: rr.right,
      rowRight: er.right,
      rowScrollW: el.scrollWidth,
      rowClientW: el.clientWidth,
      docScrollW: doc.scrollWidth,
      docClientW: doc.clientWidth,
      viewportW: window.innerWidth,
    };
    if (isOffscreen) {
      const main = el.querySelector(".boring-decision-offscreen-main");
      const btn = el.querySelector("button");
      if (main && btn) {
        const mr = main.getBoundingClientRect();
        const br = btn.getBoundingClientRect();
        out.btnRight = br.right;
        out.mainRight = mr.right;
        out.btnLeft = br.left;
      }
    }
    return out;
  }, { reasonSel, isOffscreen });

  assert.equal(m.missing, false, `${label}: reason element exists`);
  assert.ok(m.text.includes(expectedText), `${label}: full reason text is present`);
  assert.notEqual(m.textOverflow, "ellipsis", `${label}: no ellipsis truncation`);
  assert.notEqual(m.whiteSpace, "nowrap", `${label}: reason wraps (not nowrap)`);
  assert.ok(m.clamp === "none" || !m.clamp, `${label}: no line-clamp (got ${m.clamp})`);
  assert.equal(m.clippedY, false, `${label}: not clipped vertically`);
  assert.equal(m.clippedX, false, `${label}: not clipped horizontally`);
  assert.ok(m.rowScrollW <= m.rowClientW + 1, `${label}: row has no horizontal overflow (${m.rowScrollW} vs ${m.rowClientW})`);
  assert.ok(m.reasonRight <= m.rowRight + 1, `${label}: reason stays inside row (${m.reasonRight} vs ${m.rowRight})`);
  assert.ok(m.docScrollW <= m.docClientW + 1, `${label}: no sideways page scroll (${m.docScrollW} vs ${m.docClientW})`);
  if (isOffscreen && m.btnRight !== undefined) {
    assert.ok(m.btnRight <= m.rowRight + 1, `${label}: action button stays inside row`);
    assert.ok(m.mainRight <= m.btnLeft + 1, `${label}: reason does not overlap action button`);
  }
}

for (const [width, height] of [[1440, 900], [390, 844]]) {
  test(`One Decide stopped, waiting, held, and blocked reasons wrap without clipping or sideways scroll (${width}x${height})`, { skip, timeout: 120_000 }, async (t) => {
    const agents = [
      lead(),
      stoppedWorker("stop-600", REASON_600),
      stoppedWorker("stop-path", LONG_PATH),
      waitingWorker("wait-600", REASON_600),
      waitingWorker("wait-path", LONG_PATH),
    ];
    const work = [
      heldWork("held-600", "Held 600-char task", REASON_600),
      heldWork("held-path", "Held long-path task", LONG_PATH),
      blockedWork("blk-600", "Blocked 600-char task", REASON_600),
      blockedWork("blk-path", "Blocked long-path task", LONG_PATH),
      blockedWork("blk-title-300", BLOCKED_TITLE_300, ""),
    ];

    await openFixture(t, { width, height, agents, work }, async (page) => {
      if (width < 768) {
        await page.locator("#shell-v2-phone-tab-needs").click();
      } else {
        await page.waitForSelector('[data-testid="boring-decision-desk"]', { timeout: 20_000 });
      }
      await page.getByTestId("decide-stopped-agents").waitFor({ timeout: 10_000 });
      const stoppedFold = page.getByTestId("decide-stopped-agents");
      if (!(await stoppedFold.evaluate((el) => el.open))) await stoppedFold.locator("summary").click();
      await page.getByTestId("decide-waiting-in-chat").waitFor({ timeout: 10_000 });
      await page.getByTestId("decide-held-work").waitFor({ timeout: 10_000 });
      await page.getByTestId("decide-blocked-work").waitFor({ timeout: 10_000 });

      const vp = `${width}x${height}`;
      const errors = [];
      const tryCheck = async (row, sel, expected, label, opts) => {
        try {
          await checkRow(row, sel, expected, `${vp} ${label}`, opts);
        } catch (err) {
          errors.push(err.message);
        }
      };

      // Stopped rows carry a plain summary; pressing one opens its card, where the provider's full message is one press away.
      for (const [id, full] of [["stop-600", REASON_600], ["stop-path", LONG_PATH]]) {
        const link = page.locator(`.boring-decision-stopped-link[data-ask-id="attention:${id}"]`);
        await tryCheck(link, ".boring-decision-stopped-reason", "It stopped with an error", `${id} summary`, { isOffscreen: false });
        await link.click();
        const card = page.getByTestId(`decide-mock-stopped-focus-${id}`);
        await card.getByText("Show the full message").click();
        await card.locator(FULL).waitFor({ timeout: 10_000 });
        await tryCheck(card, FULL, full, `${id} full message`, { isOffscreen: false });
      }
      await tryCheck(page.getByTestId("decide-waiting-in-chat-wait-600"), ".boring-decision-decides", REASON_600, "waiting-600", { isOffscreen: true });
      await tryCheck(page.getByTestId("decide-waiting-in-chat-wait-path"), ".boring-decision-decides", LONG_PATH, "waiting-path", { isOffscreen: true });
      await tryCheck(page.getByTestId("decide-held-held:held-600"), ".boring-decision-decides", REASON_600, "held-600", { isOffscreen: true });
      await tryCheck(page.getByTestId("decide-held-held:held-path"), ".boring-decision-decides", LONG_PATH, "held-path", { isOffscreen: true });
      // Blocked rows are shortened too: everything left out must open in the row itself.
      for (const [id, full] of [["blk-600", REASON_600], ["blk-path", LONG_PATH], ["blk-title-300", BLOCKED_TITLE_300]]) {
        const row = page.getByTestId(`decide-blocked-blocked:${id}`);
        await tryCheck(row, ".boring-decision-ask", id === "blk-title-300" ? "BBBB" : "Blocked", `${id} title`, { isOffscreen: true });
        await tryCheck(row, ".boring-decision-decides", "Stuck", `${id} summary`, { isOffscreen: true });
        await row.getByText("Show the full text").click();
        await row.locator(FULL).waitFor({ timeout: 10_000 });
        await tryCheck(row, FULL, full, `${id} full text`, { isOffscreen: true });
      }
      if (process.env.WRAP_SHOTS_DIR) await page.screenshot({ path: `${process.env.WRAP_SHOTS_DIR}/decide-full-${vp}.png` });

      assert.equal(errors.length, 0, `Wrapping failures:\n- ${errors.join("\n- ")}`);
    });
  });
}

test("idea-3663: at 320px wide the Decide LEAN chip keeps 'Option A' on one line and wraps unbroken tokens without overflow", { skip, timeout: 120_000 }, async (t) => {
  const longUrl = `https://example.com/${"unbroken_segment_".repeat(12)}report.json`;
  const decisions = [
    {
      id: "ny-00000000000000003663",
      source: "log",
      squad: "alpha",
      squadName: "Alpha",
      lane: "main",
      askerId: "lead-alpha",
      ask: "Pick a layout direction?",
      decides: "Which layout direction ships",
      lean: "Option A",
      alts: ["Option B"],
      kind: "yesno",
      ts: NOW - 60_000,
    },
    {
      id: "ny-00000000000000003664",
      source: "log",
      squad: "alpha",
      squadName: "Alpha",
      lane: "main",
      askerId: "lead-alpha",
      ask: "Open this artifact?",
      decides: "Verify unbroken URL wraps with no overflow",
      lean: longUrl,
      alts: ["Skip"],
      kind: "yesno",
      ts: NOW - 50_000,
    },
  ];
  await openFixture(t, { width: 320, height: 740, skin: "off", agents: [lead()], work: [], decisions }, async (page) => {
    await page.locator("#shell-v2-phone-tab-needs").click();
    const leanBtn = page.getByTestId("boring-decision-lean-ny-00000000000000003663");
    await leanBtn.waitFor({ timeout: 15_000 });
    const urlBtn = page.getByTestId("boring-decision-lean-ny-00000000000000003664");
    await urlBtn.waitFor({ timeout: 15_000 });

    const metrics = await page.evaluate(() => {
      const readLines = (el) => {
        const lines = [];
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const text = node.textContent ?? "";
          for (let i = 0; i < text.length; i++) {
            const range = document.createRange();
            range.setStart(node, i);
            range.setEnd(node, i + 1);
            const rect = range.getClientRects()[0];
            if (!rect) continue;
            const y = Math.round(rect.top);
            if (!lines.length || Math.abs(lines[lines.length - 1].y - y) > 4) {
              lines.push({ y, text: text[i] });
            } else {
              lines[lines.length - 1].text += text[i];
            }
          }
        }
        return lines.map((l) => l.text);
      };
      const optBtn = document.querySelector('[data-testid="boring-decision-lean-ny-00000000000000003663"]');
      const urlEl = document.querySelector('[data-testid="boring-decision-lean-ny-00000000000000003664"]');
      const labelSpan = optBtn.querySelectorAll("span")[1];
      const hintSpan = optBtn.querySelector(".boring-decision-lean-hint");
      const optCs = getComputedStyle(optBtn);
      return {
        overflowWrap: optCs.overflowWrap,
        wordBreak: optCs.wordBreak,
        labelLines: readLines(labelSpan),
        hintLines: readLines(hintSpan),
        optOverflow: optBtn.scrollWidth > optBtn.clientWidth + 1,
        urlOverflow: urlEl.scrollWidth > urlEl.clientWidth + 1,
        docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      };
    });

    assert.equal(metrics.overflowWrap, "break-word");
    assert.equal(metrics.wordBreak, "normal");
    assert.deepEqual(metrics.labelLines, ["Option A"], "LEAN chip label must not wrap mid-word at 320px");
    assert.equal(metrics.optOverflow, false, "Option A button must not overflow horizontally at 320px");
    assert.equal(metrics.urlOverflow, false, "unbroken URL button must wrap without horizontal overflow at 320px");
    assert.equal(metrics.docOverflow, false, "page must not scroll sideways at 320px");
  });
});
