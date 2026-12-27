// @desk C2 e2e (docs/PLAN_DESK_DD_CHOICES.md):
// Drives the built app in Playwright at 1920x1080 and 3200x1800@1.2, dark and light,
// verifying option definitions wrap, Show source expands to plain-text excerpt (HTML-looking
// context renders as literal text), picking B + typing a veto reply sends ONE prompt with
// both lines through buildAnswerPrompt/quoteLine, and staged answers survive F1 toggles.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, ensureDist, findBrowser, resolvePlaywright, browserSkipReason, shotsDir, cleanupShotsDir, withStepTimeout, closeBrowser, closeServer } from "../scripts/ui-overlap/env.mjs";
import { buildAnswerPrompt, choiceLabel, validateAnswerBatch } from "../server/decisions.mjs";

let pw, exe, server, baseUrl, browser, unavailable;
let tornDown = false;
const SHOTS_DIR = shotsDir("desk-c2");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };

const TEAMS = [
  { id: "vibesquad", name: "VibeSquad", color: "#58a6ff", paths: [], lanes: [{ id: "vibesquad", name: "Hub", hub: true }, { id: "desk", name: "Desk", code: "desk" }] },
  { id: "ledger", name: "Ledger", color: "#a371f7", paths: [], lanes: [{ id: "ledger", name: "Hub", hub: true }, { id: "data", name: "Data", code: "dat" }] },
];

const HTML_CONTEXT = [
  "Source check with HTML-like tokens:",
  `<img src=x onerror="window.__c2xss=1"><script>window.__c2xss=2</script><b>not-bold</b>`,
  "(a) survivor-only: keep only listed tickers and report coverage %",
  "(b) stop at A1: ship the A1 universe and defer delisted data",
].join("\n");

let state;
function resetBackend() {
  const now = Date.now();
  const m = (mins) => now - mins * 60_000;
  const iso = (mins) => new Date(m(mins)).toISOString();
  state = {
    deliveredPrompts: [],
    items: [
      {
        id: "ny-00000000000000000001",
        source: "log",
        squad: "vibesquad",
        squadName: "VibeSquad",
        lane: "desk",
        askerId: "a-vs-ov",
        asker: { id: "a-vs-ov", title: "Overlord", live: true },
        ask: "Partial-fill entry handling: A, B, or C? Also add a veto window on the check-5 same-ticker block?",
        decides: "A spec change for partial-fill entries, plus whether the owner can veto the check-5 block.",
        lean: "",
        alts: [
          "A: fill-or-kill at entry — cancel the order unless it fills completely",
          "B: keep the partial fill and resize the stop to the filled size",
          "C: top up the remainder at the next bar's open",
        ],
        kind: "yesno",
        structured: false,
        inferred: true,
        rawText: "Partial-fill entry handling: A, B, or C? Also add a veto window on the check-5 same-ticker block?",
        context: [
          "Partial fills are the last open question on the entry path.",
          "A) fill-or-kill at entry: cancel the order unless it fills completely",
          "B) keep the partial fill and resize the stop to the filled size",
          "C) top up the remainder at the next bar's open",
          "Separately: should I add a 30s veto window on the check-5 same-ticker block?",
        ].join("\n"),
        ts: m(40),
      },
      {
        id: "ny-00000000000000000002",
        source: "label",
        squad: "ledger",
        squadName: "Ledger",
        lane: "data",
        askerId: "a-ld-1",
        asker: { id: "a-ld-1", title: "Data · Lead 1", live: true },
        ask: "U11 survivorship: (a) survivor-only with coverage %, or (b) stop at A1?",
        decides: "Sets U11 scope and whether delisted rows are deferred.",
        lean: "b",
        alts: [
          "a: survivor-only — keep only listed tickers and report coverage %",
          "b: stop at A1 — ship the A1 universe and defer delisted data",
        ],
        kind: "yesno",
        structured: false,
        inferred: true,
        context: HTML_CONTEXT,
        ts: m(25),
      },
      {
        id: "ny-00000000000000000003",
        source: "log",
        squad: "vibesquad",
        squadName: "VibeSquad",
        lane: "desk",
        askerId: "a-vs-ld",
        asker: { id: "a-vs-ld", title: "Desk · Lead 2", live: true },
        ask: "Ship C2 choice definitions card?",
        decides: "Plain structured card with no context should not show Show source.",
        lean: "Yes, ship C2",
        alts: ["Hold"],
        kind: "yesno",
        structured: true,
        ts: m(10),
      },
      {
        id: "ny-00000000000000000004",
        source: "log",
        squad: "vibesquad",
        squadName: "VibeSquad",
        lane: "desk",
        askerId: "a-vs-ld",
        asker: { id: "a-vs-ld", title: "Desk · Lead 2", live: true },
        ask: "Keep default retry count at 3?",
        decides: "Redundant context matching ask should hide Show source (L2 idea-1150).",
        lean: "Keep 3",
        alts: ["Raise to 5"],
        kind: "yesno",
        structured: false,
        inferred: true,
        context: "  keep   default  retry count at 3?  ",
        ts: m(5),
      },
    ],
    logs: {
      vibesquad: [{ ts: iso(15), lane: "desk", agent: "Desk · Lead 2", type: "done", text: "C1 choices context merged", refs: [] }],
      ledger: [{ ts: iso(20), lane: "data", agent: "Data · Lead 1", type: "done", text: "U11 coverage benchmark ready", refs: [] }],
    },
  };
}

before(async () => {
  pw = resolvePlaywright();
  exe = findBrowser();
  const why = browserSkipReason({ pw, exe });
  if (why) { unavailable = why; return; }
  await withStepTimeout("ensureDist", () => ensureDist(), 330_000);
  mkdirSync(SHOTS_DIR, { recursive: true });
  resetBackend();
  const dist = path.join(REPO_ROOT, "dist");
  server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = decodeURIComponent(u.pathname);
    if (pathname === "/api/teams" && req.method === "GET") {
      res.setHeader("content-type", "application/json");
      const teams = state.extraLanes?.length
        ? TEAMS.map((t, i) => (i === 0 ? { ...t, lanes: [...t.lanes, ...state.extraLanes] } : t))
        : TEAMS;
      res.end(JSON.stringify({ teams, folders: [], revision: "c2-demo" }));
      return;
    }
    if (pathname === "/__vibesquad/decisions" && req.method === "GET") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, items: state.items, count: state.items.length, agentsOk: true, generatedAt: new Date().toISOString() }));
      return;
    }
    if (pathname === "/__vibesquad/decisions/answer" && req.method === "POST") {
      if (state.failNext) { state.failNext = false; res.statusCode = 500; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ok: false, error: "boom" })); return; }
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        const body = JSON.parse(raw || "{}");
        const validated = validateAnswerBatch(body);
        const results = [];
        for (const ans of validated) {
          const item = state.items.find((i) => i.id === ans.id);
          if (!item) { results.push({ id: ans.id, choice: ans.choice, status: "rejected", error: "unknown" }); continue; }
          const prompt = buildAnswerPrompt(item, ans, { ownerName: "Owner", target: item.asker?.title, via: "asker" });
          const summary = choiceLabel(item, ans);
          const summaryFull = choiceLabel(item, ans, { optMax: Infinity, replyMax: Infinity });
          state.deliveredPrompts.push({ id: ans.id, choice: ans.choice, altIndex: ans.altIndex, text: ans.text, prompt, summary, summaryFull });
          state.items = state.items.filter((i) => i.id !== ans.id);
          results.push({ id: ans.id, choice: ans.choice, status: ans.choice === "dismiss" ? "dismissed" : "delivered", target: item.askerId, via: "asker", logged: true, summary, summaryFull });
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, results }));
      });
      return;
    }
    if (pathname === "/__vibesquad/log" && req.method === "GET") {
      const team = u.searchParams.get("team") || "";
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(state.logs[team] ?? []));
      return;
    }
    let fp = path.join(dist, pathname === "/" ? "index.html" : pathname);
    if (!existsSync(fp) || statSync(fp).isDirectory()) { res.statusCode = 404; res.end("nf"); return; }
    res.setHeader("content-type", MIME[path.extname(fp).toLowerCase()] ?? "application/octet-stream");
    createReadStream(fp).on("error", () => { res.statusCode = 404; res.end(); }).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const launching = pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"], timeout: 45_000 });
  launching.then((b) => { browser ??= b; if (tornDown) void closeBrowser(b, { force: true }); }, () => {});
  browser = await withStepTimeout("chromium.launch", () => launching, 47_000);
});

after(async () => {
  tornDown = true;
  cleanupShotsDir(SHOTS_DIR);
  // Bounded teardown: a pending Playwright await must never keep Chromium/server (and the suite slot) alive.
  await Promise.all([closeBrowser(browser, { force: true }), closeServer(server)]);
});

const STEP_MS = 30_000;
// Bounded browser steps: abort-aware (t.signal) so a hung Playwright await never outlives its test.
const bstep = (label, work, t, ms = STEP_MS) => withStepTimeout(label, work, ms, { signal: t?.signal });
const closeContext = (context) => withStepTimeout("context.close", () => context.close(), 5000).catch(() => {});
async function newDeskContext(t, opts) {
  const context = await bstep("openDesk: browser.newContext", () => browser.newContext(opts), t);
  context.setDefaultTimeout?.(STEP_MS);
  context.setDefaultNavigationTimeout?.(STEP_MS);
  return context;
}
async function newDeskPage(t, context) {
  const page = await bstep("openDesk: context.newPage", () => context.newPage(), t);
  page.setDefaultTimeout?.(STEP_MS);
  page.setDefaultNavigationTimeout?.(STEP_MS);
  return page;
}

async function openDesk({ theme, width, height, dpr = 1 }, t) {
  const context = await newDeskContext(t, { viewport: { width, height }, deviceScaleFactor: dpr, colorScheme: theme });
  await bstep("openDesk: context.addInitScript", () => context.addInitScript(`try{ localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); const p=JSON.parse(localStorage.getItem("vs.prefs.v1")||"{}"); localStorage.setItem("vs.prefs.v1", JSON.stringify({...p,"app.theme":"${theme}"})); }catch{}`), t);
  const page = await newDeskPage(t, context);
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await bstep("openDesk: page.goto", () => page.goto(`${baseUrl}/?demo=`, { waitUntil: "domcontentloaded" }), t);
  await bstep("openDesk: Decide", () => page.getByTestId("boring-decisions-nav").click(), t);
  await page.waitForSelector('[data-testid="boring-decision-card-ny-00000000000000000001"]', { timeout: 20000 });
  await page.waitForTimeout(400);
  return { context, page, errs };
}

for (const cfg of [
  { name: "dark-1920", theme: "dark", width: 1920, height: 1080, dpr: 1, fullDrive: true },
  { name: "light-1920", theme: "light", width: 1920, height: 1080, dpr: 1, fullDrive: false },
  { name: "dark-3200", theme: "dark", width: 3200, height: 1800, dpr: 1.2, fullDrive: false },
  { name: "light-3200", theme: "light", width: 3200, height: 1800, dpr: 1.2, fullDrive: false },
]) {
  test(`C2 e2e (${cfg.name}): option definitions wrap, Show source plain text, mixed ask sends one prompt`, { timeout: 240_000 }, async (t) => {
    if (unavailable) { t.skip(unavailable); return; }
    resetBackend();
    const { context, page, errs } = await openDesk(cfg, t);
    try {
      const pfId = "ny-00000000000000000001";
      const svId = "ny-00000000000000000002";
      const plainId = "ny-00000000000000000003";

      // 1. Option buttons show full definitions and wrap instead of truncating
      const altA = page.locator(`[data-testid="boring-decision-alt-${pfId}-0"]`);
      const altB = page.locator(`[data-testid="boring-decision-alt-${pfId}-1"]`);
      const altC = page.locator(`[data-testid="boring-decision-alt-${pfId}-2"]`);
      assert.equal(await altA.textContent(), "A: fill-or-kill at entry — cancel the order unless it fills completely");
      assert.equal(await altB.textContent(), "B: keep the partial fill and resize the stop to the filled size");
      assert.equal(await altC.textContent(), "C: top up the remainder at the next bar's open");
      assert.equal(await altA.evaluate((el) => getComputedStyle(el).whiteSpace), "normal", "option buttons wrap");

      const svA = page.locator(`[data-testid="boring-decision-alt-${svId}-0"]`);
      const svB = page.locator(`[data-testid="boring-decision-alt-${svId}-1"]`);
      assert.equal(await svA.textContent(), "a: survivor-only — keep only listed tickers and report coverage %");
      assert.equal(await svB.textContent(), "Leanb: stop at A1 — ship the A1 universe and defer delisted data");

      // C2b: the bare-letter lean "b" shows option b's definition (no "Lean b" button, no duplicate answer)
      assert.equal(await page.locator(`[data-testid="boring-decision-lean-${svId}"]`).count(), 0, "no separate lean button");
      assert.match((await svB.textContent()) ?? "", /^Lean\s*b: stop at A1/);
      assert.match(await svB.getAttribute("class"), /is-lean/);
      // C2b: 2+ options -> "None of these"; one lean + one alt is also 2 options
      assert.equal((await page.locator(`[data-testid="boring-decision-not-${pfId}"]`).textContent())?.trim(), "None of these");
      assert.equal((await page.locator(`[data-testid="boring-decision-not-${svId}"]`).textContent())?.trim(), "None of these");

      // Plain structured card without context and inferred card with redundant context have no Show source toggle (idea-1150)
      const redundantId = "ny-00000000000000000004";
      assert.equal(await page.locator(`[data-testid="boring-decision-source-toggle-${plainId}"]`).count(), 0);
      assert.equal(await page.locator(`[data-testid="boring-decision-source-toggle-${redundantId}"]`).count(), 0, "redundant excerpt hides Show source");

      // 2. Show source expands to the excerpt (keyboard accessible, aria-expanded)
      const pfToggle = page.locator(`[data-testid="boring-decision-source-toggle-${pfId}"]`);
      assert.equal(await pfToggle.getAttribute("aria-expanded"), "false");
      await pfToggle.focus();
      await page.keyboard.press("Enter");
      assert.equal(await pfToggle.getAttribute("aria-expanded"), "true");
      const pfBody = page.locator(`[data-testid="boring-decision-source-body-${pfId}"]`);
      assert.match((await pfBody.textContent()) ?? "", /A\) fill-or-kill at entry/);
      const bodyStyle = await pfBody.evaluate((el) => ({
        ws: getComputedStyle(el).whiteSpace,
        ovY: getComputedStyle(el).overflowY,
        maxH: parseFloat(getComputedStyle(el).maxHeight),
      }));
      assert.equal(bodyStyle.ws, "pre-wrap");
      assert.equal(bodyStyle.ovY, "auto");
      assert.ok(bodyStyle.maxH > 180 && bodyStyle.maxH <= 260, `max-height ~12 lines: ${bodyStyle.maxH}`);

      // Capture viewport shot with Show source expanded on card 1
      await page.screenshot({ path: path.join(SHOTS_DIR, `${cfg.name}.png`), fullPage: false });

      if (cfg.fullDrive) {
        // 3. HTML-looking context renders strictly as plain text (no DOM injection, no script execution)
        const svToggle = page.locator(`[data-testid="boring-decision-source-toggle-${svId}"]`);
        await svToggle.click();
        const svBody = page.locator(`[data-testid="boring-decision-source-body-${svId}"]`);
        const svCheck = await svBody.evaluate((el) => ({
          text: el.textContent,
          childElements: el.querySelectorAll("*").length,
          xss: window.__c2xss,
        }));
        assert.equal(svCheck.childElements, 0, "HTML-looking context creates zero child DOM elements");
        assert.equal(svCheck.xss, undefined, "no script/onerror executed");
        assert.match(svCheck.text ?? "", /<script>window\.__c2xss=2<\/script>/, "tags appear literally as text");
        assert.match(svCheck.text ?? "", /<b>not-bold<\/b>/, "bold tag appears literally as text");

        // 4. Mixed ask: pick B + type veto reply, verify survives F1 toggle, then send ONE prompt with both lines
        await altB.click();
        assert.equal(await altB.getAttribute("aria-pressed"), "true");
        const pfInput = page.locator(`[data-testid="boring-decision-input-${pfId}"]`);
        await pfInput.fill("Yes, add a 30s veto window");

        // F1 filter toggle preserves staged mixed-ask answer
        await page.locator('[data-testid="boring-decision-pill-vibesquad"]').click();
        assert.equal(await page.locator('[data-testid="boring-decision-send-btn"]').textContent(), "Send 0 answers · +1 in other projects (VibeSquad)");
        await page.locator('[data-testid="boring-decision-pill-vibesquad"]').click();
        assert.equal(await altB.getAttribute("aria-pressed"), "true", "option B survived F1 toggle");
        assert.equal(await pfInput.inputValue(), "Yes, add a 30s veto window", "veto reply survived F1 toggle");
        assert.equal(await page.locator('[data-testid="boring-decision-send-btn"]').textContent(), "Send 1 answer");

        // Send now (skipping 5s undo wait via Send now button)
        await page.locator('[data-testid="boring-decision-send-btn"]').click();
        await page.waitForSelector('[data-testid="boring-decision-send-now-btn"]', { timeout: 5000 });
        await page.locator('[data-testid="boring-decision-send-now-btn"]').click();
        await page.waitForFunction(() => !document.querySelector('[data-testid="boring-decision-card-ny-00000000000000000001"]'), { timeout: 10000 });

        assert.equal(state.deliveredPrompts.length, 1, "sent ONE prompt for the mixed ask");
        const delivered = state.deliveredPrompts[0];
        assert.equal(delivered.choice, "alt");
        assert.equal(delivered.altIndex, 1);
        assert.equal(delivered.text, "Yes, add a 30s veto window");
        assert.match(delivered.prompt, /Owner's answer: Go with option 2: "B: keep the partial fill and resize the stop to the filled size"\./);
        assert.match(delivered.prompt, /--- BEGIN owner reply \(Owner\) ---\nYes, add a 30s veto window\n--- END owner reply ---/);

        // L2 idea-1154: "Sent 1 answer." banner is collapsed by default and expands via keyboard to list option + reply matching server log
        assert.equal(await page.locator('[data-testid="boring-decision-banner"]').textContent(), "Sent 1 answer.");
        const bannerToggle = page.locator('[data-testid="boring-decision-banner-toggle"]');
        assert.equal(await bannerToggle.getAttribute("aria-expanded"), "false", "sent banner collapsed by default");
        assert.equal(await bannerToggle.getAttribute("aria-controls"), null, "no dangling aria-controls while collapsed");
        assert.equal(await page.locator('[data-testid="boring-decision-banner-details"]').count(), 0);
        await bannerToggle.focus();
        await page.keyboard.press("Enter");
        assert.equal(await bannerToggle.getAttribute("aria-expanded"), "true");
        assert.equal(await bannerToggle.getAttribute("aria-controls"), "boring-decision-banner-details");
        const sentRow = page.locator(`[data-testid="boring-decision-banner-item-${pfId}"]`);
        assert.match((await sentRow.textContent()) ?? "", new RegExp(delivered.summaryFull.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
        await page.keyboard.press("Enter");
        assert.equal(await bannerToggle.getAttribute("aria-expanded"), "false");
      }

      if (cfg.fullDrive) {
        // C2b: picking the lean-marked option b sends the option's definition, with the reply note kept
        const sv = page.locator(`[data-testid="boring-decision-alt-${svId}-1"]`);
        await sv.click();
        await page.locator(`[data-testid="boring-decision-input-${svId}"]`).fill("go");
        await page.locator('[data-testid="boring-decision-send-btn"]').click();
        await page.waitForSelector('[data-testid="boring-decision-send-now-btn"]', { timeout: 5000 });
        await page.locator('[data-testid="boring-decision-send-now-btn"]').click();
        await page.waitForFunction(() => !document.querySelector('[data-testid="boring-decision-card-ny-00000000000000000002"]'), { timeout: 10000 });
        const d2 = state.deliveredPrompts.find((d) => d.id === svId);
        assert.equal(d2.choice, "alt");
        assert.match(d2.prompt, /Go with option 2: "b: stop at A1/);

        // L2 idea-1154: new send resets disclosure to collapsed; expanding shows d2's server summary
        const bannerToggle2 = page.locator('[data-testid="boring-decision-banner-toggle"]');
        assert.equal(await bannerToggle2.getAttribute("aria-expanded"), "false");
        await bannerToggle2.click();
        assert.equal(await bannerToggle2.getAttribute("aria-expanded"), "true");
        assert.match((await page.locator(`[data-testid="boring-decision-banner-item-${svId}"]`).textContent()) ?? "", /option 2 "b: stop at A1.*\+ reply "go"/);
      }

      assert.deepEqual(errs, [], `no pageerrors: ${errs.join("; ")}`);
    } finally {
      await closeContext(context);
    }
  });
}

test("L3 e2e: Use all leans skips bare-letter leans ('need a look'); Sent list shows full text and survives typing", { timeout: 240_000 }, async (t) => {
  if (unavailable) { t.skip(unavailable); return; }
  const longOpt = "Alpha: " + "ship the whole universe including delisted names and report coverage per sector ".repeat(3).trim();
  const seed = () => {
    resetBackend();
    state.items.push({
    id: "ny-00000000000000000005", source: "log", squad: "vibesquad", squadName: "VibeSquad", lane: "desk",
    askerId: "a-vs-ld", asker: { id: "a-vs-ld", title: "Desk · Lead 2", live: true },
    ask: "Which scope for the long option card?", decides: "L3 full-text wrap", lean: "C", alts: [longOpt, "Beta: hold"],
    kind: "yesno", structured: true, ts: Date.now() - 2 * 60_000,
  });
  };
  for (const cfg of [{ theme: "dark", width: 1920, height: 1080, dpr: 1 }, { theme: "light", width: 3200, height: 1800, dpr: 1.2 }]) {
    seed();
    const { context, page, errs } = await openDesk(cfg, t);
    try {
      const id5 = "ny-00000000000000000005";
      await page.waitForSelector(`[data-testid="boring-decision-card-${id5}"]`);
      // idea-1161: 3 sendable leans (2,3,4); the bare "C" lean (no option C) is skipped and counted separately
      // The batch bar appears once an answer is queued (needs-collapse): hand-stage card 3's lean, then the bar offers the other two.
      await page.locator('[data-testid="boring-decision-lean-ny-00000000000000000003"]').click();
      const btn = page.locator('[data-testid="boring-decision-stage-leans"]');
      assert.equal((await btn.textContent())?.trim(), "Use all leans (2)");
      assert.equal((await page.locator('[data-testid="boring-decision-need-look"]').textContent())?.trim(), "1 need a look");
      await btn.click();
      assert.equal(await page.locator('[data-testid="boring-decision-send-btn"]').textContent(), "Send 3 answers");
      assert.equal(await page.locator('[data-testid="boring-decision-stage-leans"]').count(), 0);
      assert.equal(await page.locator(`[data-testid="boring-decision-lean-${id5}"]`).getAttribute("aria-pressed"), "false", "bare lean not staged by the batch action");
      // hand-clicking the card's own lean stays allowed and clears the need-a-look count
      await page.locator(`[data-testid="boring-decision-lean-${id5}"]`).click();
      assert.equal(await page.locator(`[data-testid="boring-decision-lean-${id5}"]`).getAttribute("aria-pressed"), "true");
      assert.equal(await page.locator('[data-testid="boring-decision-need-look"]').count(), 0);
      await page.locator(`[data-testid="boring-decision-lean-${id5}"]`).click(); // unstage again
      // stage the long option plus a long reply for card 5 only: clear other staged answers by sending just a custom batch
      await page.locator(`[data-testid="boring-decision-alt-${id5}-0"]`).click();
      const longReply = "Reply tail: " + "wrapping-without-spaces-".repeat(12) + "THE-END";
      await page.locator(`[data-testid="boring-decision-input-${id5}"]`).fill(longReply);
      await page.locator('[data-testid="boring-decision-send-btn"]').click();
      await page.locator('[data-testid="boring-decision-send-now-btn"]').click();
      await page.waitForFunction((i) => !document.querySelector(`[data-testid="boring-decision-card-${i}"]`), id5, { timeout: 10000 });
      await page.locator('[data-testid="boring-decision-banner-toggle"]').click();
      const row = page.locator(`[data-testid="boring-decision-banner-item-${id5}"]`);
      const txt = (await row.textContent()) ?? "";
      assert.ok(txt.includes("report coverage per sector\""), `full option text, no cut: ${txt}`);
      assert.ok(txt.includes("THE-END"), "full reply text");
      assert.ok(!txt.includes("…"), "no ellipsis cut in the Sent list");
      const fit = await page.locator('[data-testid="boring-decision-banner-details"]').evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, de: document.documentElement.scrollWidth, dw: document.documentElement.clientWidth }));
      assert.ok(fit.sw <= fit.cw + 1, `list does not overflow horizontally ${JSON.stringify(fit)}`);
      assert.ok(fit.de <= fit.dw + 1, `page does not overflow ${JSON.stringify(fit)}`);
      // idea-1160: a keystroke in another card keeps the details behind a quiet "Last sent · N" line
      const other = "ny-00000000000000000001";
      await page.locator(`[data-testid="boring-decision-input-${other}"]`).fill("x");
      assert.equal(await page.locator('[data-testid="boring-decision-banner"]').count(), 0, "banner text gone after editing");
      assert.equal(await page.locator('[data-testid="boring-decision-banner-details"]').count(), 0, "collapsed after editing");
      const quiet = page.locator('[data-testid="boring-decision-banner-toggle"]');
      assert.equal((await quiet.textContent())?.trim(), "Last sent · 4 ▸");
      await quiet.click();
      assert.ok(((await page.locator(`[data-testid="boring-decision-banner-item-${id5}"]`).textContent()) ?? "").includes("THE-END"), "details survive a keystroke");
      assert.deepEqual(errs, []);
    } finally {
      await closeContext(context);
    }
  }
});

test("L3 fix e2e: a failed second batch never shows the previous batch's details", { timeout: 240_000 }, async (t) => {
  if (unavailable) { t.skip(unavailable); return; }
  resetBackend();
  const { context, page, errs } = await openDesk({ theme: "dark", width: 1920, height: 1080, dpr: 1 }, t);
  try {
    const sendNow = async () => {
      await page.locator('[data-testid="boring-decision-send-btn"]').click();
      await page.locator('[data-testid="boring-decision-send-now-btn"]').click();
    };
    const id1 = "ny-00000000000000000001";
    const id3 = "ny-00000000000000000003";
    await page.locator(`[data-testid="boring-decision-alt-${id1}-0"]`).click();
    await sendNow();
    await page.waitForFunction((i) => !document.querySelector(`[data-testid="boring-decision-card-${i}"]`), id1, { timeout: 10000 });
    assert.equal((await page.locator('[data-testid="boring-decision-banner"]').textContent())?.trim(), "Sent 1 answer.");
    assert.equal(await page.locator('[data-testid="boring-decision-banner-toggle"]').count(), 1);
    state.failNext = true;
    await page.locator(`[data-testid="boring-decision-alt-${id3}-0"]`).click();
    await sendNow();
    await page.waitForFunction(() => /boom|fail|error/i.test(document.querySelector('[data-testid="boring-decision-banner"]')?.textContent ?? ""), null, { timeout: 10000 });
    assert.equal(await page.locator('[data-testid="boring-decision-banner-toggle"]').count(), 0, "no Details toggle on the error banner");
    assert.equal(await page.locator(`[data-testid="boring-decision-banner-item-${id1}"]`).count(), 0, "previous batch details not shown");
    assert.equal(await page.locator('[data-testid="boring-decision-banner-details"]').count(), 0);
    assert.deepEqual(errs.filter((e) => !/500/.test(e)), []);
  } finally {
    await closeContext(context);
  }
});

test("S2 e2e (idea-1081, idea-1164, idea-1165): rail 8-char code fit, need-a-look button jumps/focuses/flashes/cycles, Sent rows wrap inline at 1600", { timeout: 240_000 }, async (t) => {
  if (unavailable) { t.skip(unavailable); return; }
  const longOpt = "Alpha: " + "ship the full dataset with coverage metrics per sector ".repeat(3).trim();
  const seedS2 = () => {
    resetBackend();
    state.extraLanes = [
      { id: "plugins", name: "Plugins", code: "plugins" },
      { id: "art-direction", name: "Art Direction" },
    ];
    state.logs.vibesquad.push(
      { ts: new Date(Date.now() - 10 * 60_000).toISOString(), lane: "plugins", agent: "Plugins · Lead 1", type: "done", text: "Plugin manifest updated", refs: [] },
      { ts: new Date(Date.now() - 12 * 60_000).toISOString(), lane: "art-direction", agent: "Art Direction · Lead 1", type: "done", text: "Palette pass complete", refs: [] },
    );
    state.items.push(
      {
        id: "ny-00000000000000000005", source: "log", squad: "vibesquad", squadName: "VibeSquad", lane: "desk",
        askerId: "a-vs-ld", asker: { id: "a-vs-ld", title: "Desk · Lead 2", live: true },
        ask: "First unresolved bare-letter lean card?", decides: "S2 jump target 1", lean: "C", alts: [longOpt, "Beta: hold"],
        kind: "yesno", structured: true, ts: Date.now() - 3 * 60_000,
      },
      {
        id: "ny-00000000000000000006", source: "log", squad: "ledger", squadName: "Ledger", lane: "data",
        askerId: "a-ld-1", asker: { id: "a-ld-1", title: "Data · Lead 1", live: true },
        ask: "Second unresolved bare-letter lean card?", decides: "S2 jump target 2", lean: "D", alts: ["A: keep", "B: drop"],
        kind: "yesno", structured: true, ts: Date.now() - 2 * 60_000,
      },
    );
  };

  // 1. idea-1081 (1920 wide rail) + idea-1164 (need a look button cycles)
  seedS2();
  {
    const { context, page, errs } = await openDesk({ theme: "dark", width: 1920, height: 1080, dpr: 1 }, t);
    try {
      const id5 = "ny-00000000000000000005";
      const id6 = "ny-00000000000000000006";
      await page.waitForSelector(`[data-testid="boring-decision-card-${id6}"]`);

      // idea-1081: 8-char lane codes in wide rail fit unclipped (measured via Range width vs content box); long slugs ellipsis + title
      const railCheck = await page.evaluate(() => {
        const lines = [...document.querySelectorAll(".boring-decision-strip-line")];
        const chips = [];
        for (const l of lines) {
          const code = l.querySelector(".boring-decision-code");
          if (!code) continue;
          const cs = getComputedStyle(code);
          const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth);
          const contentW = code.getBoundingClientRect().width - pad;
          const range = document.createRange();
          range.selectNodeContents(code);
          const textW = range.getBoundingClientRect().width;
          chips.push({
            text: code.textContent || "",
            title: code.getAttribute("title") || "",
            h: code.getBoundingClientRect().height,
            contentW,
            textW,
            clipped: textW > contentW + 0.5,
          });
        }
        const evTrunc = [...document.querySelectorAll(".boring-decision-strip-event > span:last-child")]
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.textContent);
        return { chips, evTrunc };
      });
      assert.ok(railCheck.chips.length > 0, "rail renders code chips");
      const eightChar = railCheck.chips.find((c) => c.text === "@plugins");
      const longSlug = railCheck.chips.find((c) => c.text === "@art-direction");
      assert.ok(eightChar, `8-char @plugins chip present: ${JSON.stringify(railCheck.chips)}`);
      assert.equal(eightChar.clipped, false, `8-char @plugins fits unclipped: ${JSON.stringify(eightChar)}`);
      assert.ok(longSlug, `long slug @art-direction chip present: ${JSON.stringify(railCheck.chips)}`);
      assert.equal(longSlug.title, "@art-direction", "long slug has full title tooltip");
      assert.ok(longSlug.h <= 22, "long slug stays single line");
      for (const c of railCheck.chips) {
        assert.ok(c.h <= 22, `chip does not wrap: ${JSON.stringify(c)}`);
        assert.equal(c.title, c.text, `chip has full title: ${JSON.stringify(c)}`);
        if (c.text.length <= 8) {
          assert.equal(c.clipped, false, `<=8-char code fits unclipped: ${JSON.stringify(c)}`);
        }
      }
      assert.deepEqual(railCheck.evTrunc, [], `0 rail events truncated at 1920: ${JSON.stringify(railCheck.evTrunc)}`);

      // idea-1164: "2 need a look" is a button; clicks scroll, focus, flash, and cycle through id5 -> id6 -> id5
      // The bar (with its need-a-look button) exists once an answer is queued: hand-stage card 3's lean first.
      await page.locator('[data-testid="boring-decision-lean-ny-00000000000000000003"]').click();
      const needBtn = page.locator('[data-testid="boring-decision-need-look"]');
      assert.equal(await needBtn.evaluate((el) => el.tagName), "BUTTON");
      assert.equal((await needBtn.textContent())?.trim(), "2 need a look");
      assert.ok((await needBtn.getAttribute("title"))?.length > 0, "button has tooltip explaining cause");

      await needBtn.click();
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), `boring-decision-card-${id5}`);
      await page.waitForFunction((i) => document.querySelector(`[data-testid="boring-decision-card-${i}"]`)?.classList.contains("is-flash"), id5, { timeout: 2000 });

      await needBtn.click();
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), `boring-decision-card-${id6}`);
      await page.waitForFunction((i) => document.querySelector(`[data-testid="boring-decision-card-${i}"]`)?.classList.contains("is-flash"), id6, { timeout: 2000 });

      await needBtn.click();
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), `boring-decision-card-${id5}`, "third click wraps back to first card");
      assert.deepEqual(errs, []);
    } finally {
      await closeContext(context);
    }
  }

  // 2. idea-1165: long Sent-list row wraps inline at 1600 so @desk is not alone on line 1, with zero horizontal overflow
  seedS2();
  {
    const { context, page, errs } = await openDesk({ theme: "dark", width: 1600, height: 900, dpr: 1 }, t);
    try {
      const id5 = "ny-00000000000000000005";
      await page.waitForSelector(`[data-testid="boring-decision-card-${id5}"]`);
      await page.locator(`[data-testid="boring-decision-alt-${id5}-0"]`).click();
      const longReply = "Long note: " + "segment-without-breaks-".repeat(12) + "END";
      await page.locator(`[data-testid="boring-decision-input-${id5}"]`).fill(longReply);
      await page.locator('[data-testid="boring-decision-send-btn"]').click();
      await page.locator('[data-testid="boring-decision-send-now-btn"]').click();
      await page.waitForFunction((i) => !document.querySelector(`[data-testid="boring-decision-card-${i}"]`), id5, { timeout: 10000 });
      await page.locator('[data-testid="boring-decision-banner-toggle"]').click();

      const wrap = await page.locator(`[data-testid="boring-decision-banner-item-${id5}"]`).evaluate((li) => {
        const lane = li.querySelector(".boring-decision-banner-lane");
        const sum = li.querySelector(".boring-decision-banner-summary");
        const list = li.closest('[data-testid="boring-decision-banner-details"]');
        const laneRect = lane.getBoundingClientRect();
        const sumFirstRect = sum.getClientRects()[0];
        return {
          laneTop: laneRect.top,
          sumFirstTop: sumFirstRect?.top ?? -1,
          listSw: list.scrollWidth,
          listCw: list.clientWidth,
          docSw: document.documentElement.scrollWidth,
          docCw: document.documentElement.clientWidth,
        };
      });
      assert.ok(Math.abs(wrap.laneTop - wrap.sumFirstTop) <= 4, `@desk shares line 1 with summary (no orphan lane): ${JSON.stringify(wrap)}`);
      assert.ok(wrap.listSw <= wrap.listCw + 1, `Sent list has no horizontal overflow at 1600: ${JSON.stringify(wrap)}`);
      assert.ok(wrap.docSw <= wrap.docCw + 1, `Page has no horizontal overflow at 1600: ${JSON.stringify(wrap)}`);
      assert.deepEqual(errs, []);
    } finally {
      await closeContext(context);
    }
  }
});
