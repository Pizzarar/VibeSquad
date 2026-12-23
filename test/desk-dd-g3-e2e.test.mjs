// @desk G3 e2e (docs/PLAN_DESK_DD_FRICTION.md):
// Drives the built app in Playwright at 1920x1080 and 3200x1800@1.2, dark and light, against the real
// vibesquad-api + decisions + decision-assistant stack: verifies the "asked by 3 lanes" chip (with lane list
// in title=), the "Note to all" input beside Send, "Send N answers + note", per-recipient prompt bundling
// (including dead-asker fallback), "Note for all:" once per prompt, and failed-bundle staging preservation.
import "./setup/hermetic.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT, ensureDist, findBrowser, resolvePlaywright, browserSkipReason, shotsDir, cleanupShotsDir, withStepTimeout, closeBrowser, closeServer } from "../scripts/ui-overlap/env.mjs";

const tempDirs = [];
const mkTmp = (prefix) => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
};
const HOME = mkTmp("vs-g3-e2e-home-");
const API_ROOT = mkTmp("vs-g3-e2e-root-");
process.env.VIBESQUAD_HOME = HOME;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";

const TEAMS = [
  {
    id: "vibesquad",
    name: "VibeSquad",
    color: "#58a6ff",
    paths: [],
    lanes: [
      { id: "vibesquad", name: "VibeSquad Hub", hub: true },
      { id: "import", name: "Import", code: "import" },
      { id: "ux", name: "UX", code: "ux" },
      { id: "core-2", name: "Core 2", code: "core-2" },
      { id: "desk", name: "Desk", code: "desk" },
    ],
  },
  {
    id: "efi",
    name: "Main Game Project",
    color: "#a371f7",
    paths: [],
    lanes: [
      { id: "efi", name: "Hub", hub: true },
      { id: "quests", name: "Quests", code: "quests" },
    ],
  },
];
writeFileSync(path.join(API_ROOT, "teams.json"), JSON.stringify({ teams: TEAMS }), "utf8");

const { getLocalToken } = await import("../server/auth.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
const dec = await import("../server/decisions.mjs");

let pw, exe, server, baseUrl, browser, unavailable;
let tornDown = false;
const SHOTS_DIR = shotsDir("desk-g3");
const UX_OUT_DIR = process.env.UX_REVIEW_G3_DIR ? path.resolve(REPO_ROOT, process.env.UX_REVIEW_G3_DIR) : null;
const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".png": "image/png",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
};

const mkAgent = (id, team, lane, role, title) => ({
  id,
  title,
  status: "idle",
  createdAt: new Date(Date.now() - 6 * 3600_000).toISOString(),
  updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  labels: { team, lane, role },
});

const AGENTS = [
  mkAgent("rn-imp-ld", "vibesquad", "import", "lead", "Import · Lead 1"),
  mkAgent("rn-ux-ld", "vibesquad", "ux", "lead", "UX · Lead 1"),
  mkAgent("rn-core2-ld", "vibesquad", "core-2", "lead", "Core 2 · Lead 1"),
  mkAgent("rn-desk-ld", "vibesquad", "desk", "lead", "Desk · Lead 3"),
  mkAgent("rn-quests-ld", "efi", "quests", "lead", "Quests · Lead 2"),
];

const sends = [];
let failRecipients = new Set();
let fixtureIds = {};

function writeSquadLog(team, entries) {
  const dir = path.join(HOME, "teams", team);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "log.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : ""), "utf8");
}

function stubCapGroupingModel(capTexts) {
  const [first, ...rest] = capTexts;
  const dupSet = new Set(rest);
  return {
    async run({ prompt }) {
      const data = JSON.parse(prompt.trim().split("\n").at(-1));
      const all = [...data.items, ...data.existing];
      const firstId = all.find((i) => i.text === first)?.id ?? null;
      return {
        ok: true,
        text: JSON.stringify({
          items: data.items.map((i) => ({
            id: i.id,
            ask: i.ask || i.text,
            kind: "yesno",
            lean: "Wait for quota reset",
            alts: ["Switch reviewer pool"],
            dup_of: dupSet.has(i.text) && firstId && i.id !== firstId ? firstId : null,
          })),
        }),
      };
    },
  };
}

function resetFixture() {
  sends.length = 0;
  failRecipients = new Set();
  dec.resetDecisionStateForTest();

  const now = Date.now();
  const iso = (minsAgo) => new Date(now - minsAgo * 60_000).toISOString();
  const ny = (agent, lane, minsAgo, text, extra = {}) => ({
    ts: iso(minsAgo),
    agent,
    lane,
    type: "needs-you",
    text,
    refs: [],
    ...extra,
  });

  const cap1 = ny("rn-imp-ld", "import", 90, "Reviewers capped: wait for quota reset?", {
    summary: "Reviewers capped across lanes: wait for quota reset?",
    decides: "Holds pending reviews ~45m until the reviewer pool resets",
    do: "Wait for quota reset",
    alt: ["Switch to backup reviewer pool"],
    kind: "yesno",
  });
  const cap2 = ny("rn-ux-ld", "ux", 85, "UX reviewers capped; wait for reset?");
  const cap3 = ny("rn-core2-ld", "core-2", 80, "Core-2 reviewers capped; hold review?");
  const desk1 = ny("rn-desk-ld", "desk", 65, "Bundle Decision Desk answers per recipient?", {
    summary: "Bundle Decision Desk answers per recipient?",
    decides: "Groups staged answers per resolved recipient within each chunk",
    do: "Yes, one prompt per recipient",
    alt: ["Keep per-item prompts"],
    kind: "yesno",
  });
  const desk2 = ny("rn-desk-ld", "desk", 55, "Show 'Note for all:' once at the end of each bundled prompt?", {
    summary: "Show 'Note for all:' once at the end of each bundled prompt?",
    decides: "Places the shared note in one fenced block per recipient prompt",
    do: "Yes, once per prompt",
    alt: ["Repeat per item"],
    kind: "yesno",
  });
  const deskDead = ny("rn-desk-worker-gone", "desk", 40, "Which screenshot directory should G3 UX captures use?", {
    summary: "Which screenshot directory should G3 UX captures use?",
    decides: "Sets where UX review captures are saved",
    kind: "answer",
  });

  const q1 = ny("rn-quests-ld", "quests", 30, "Keep daily bounty resets at 00:00 UTC?", {
    summary: "Keep daily bounty resets at 00:00 UTC?",
    decides: "Controls quest rollover schedule across regions",
    do: "Keep 00:00 UTC",
    alt: ["Use local midnight"],
    kind: "yesno",
  });
  const q2 = ny("rn-quests-ld", "quests", 20, "Cap concurrent repeatable bounties at 5?", {
    summary: "Cap concurrent repeatable bounties at 5?",
    decides: "Bounds active quest log slots per player",
    do: "Cap at 5",
    alt: ["Cap at 8"],
    kind: "yesno",
  });

  writeSquadLog("vibesquad", [cap1, cap2, cap3, desk1, desk2, deskDead]);
  writeSquadLog("efi", [q1, q2]);

  const model = stubCapGroupingModel([cap1.text, cap2.text, cap3.text]);
  dec.setDecisionAssistantForTest({ runModel: model.run, hasKey: () => true, waitMs: 2000 });

  fixtureIds = {
    capHead: dec.logItemId("vibesquad", cap1),
    desk1: dec.logItemId("vibesquad", desk1),
    desk2: dec.logItemId("vibesquad", desk2),
    deskDead: dec.logItemId("vibesquad", deskDead),
    q1: dec.logItemId("efi", q1),
    q2: dec.logItemId("efi", q2),
  };
}

function saveShot(page, name) {
  const shotPath = path.join(SHOTS_DIR, name);
  return page.screenshot({ path: shotPath, fullPage: false }).then(() => {
    if (UX_OUT_DIR) {
      mkdirSync(UX_OUT_DIR, { recursive: true });
      copyFileSync(shotPath, path.join(UX_OUT_DIR, name));
    }
  });
}

before(async () => {
  pw = resolvePlaywright({ npx: false });
  exe = findBrowser();
  const why = browserSkipReason({ pw, exe });
  if (why) { unavailable = why; return; }
  await withStepTimeout("ensureDist", () => ensureDist(), 330_000);
  mkdirSync(SHOTS_DIR, { recursive: true });
  resetFixture();

  const backend = {
    async listAgents() { return AGENTS.map((a) => structuredClone(a)); },
    async sendAgentPrompt(id, text, opts) {
      if (failRecipients.has(id)) throw new Error(`agent ${id} offline`);
      sends.push({ id, text, opts });
      return { ok: true };
    },
    async updateAgent() {},
  };
  const ownerToken = getLocalToken();
  const api = createVibesquadMiddleware(API_ROOT, { backend });
  const dist = path.join(REPO_ROOT, "dist");

  server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = decodeURIComponent(u.pathname);
    if (pathname.startsWith("/__vibesquad/")) {
      req.headers["x-vibesquad-token"] = ownerToken;
      api(req, res, () => { res.statusCode = 404; res.end("nf"); });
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
  dec.setDecisionAssistantForTest();
  cleanupShotsDir(SHOTS_DIR);
  // Bounded teardown: a pending Playwright await must never keep Chromium/server (and the suite slot) alive.
  await Promise.all([closeBrowser(browser, { force: true }), closeServer(server)]);
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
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
  await bstep("openDesk: context.addInitScript", () => context.addInitScript(`try {
    localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
    const p = JSON.parse(localStorage.getItem("vs.prefs.v1") || "{}");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ ...p, "app.theme": "${theme}" }));
  } catch {}`), t);
  const page = await newDeskPage(t, context);
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await bstep("openDesk: page.goto", () => page.goto(`${baseUrl}/?demo=&view=decisions`, { waitUntil: "domcontentloaded" }), t);
  await page.waitForSelector('[data-testid="boring-decision-desk"]', { timeout: 20000 });
  await page.waitForSelector(`[data-testid="boring-decision-card-${fixtureIds.capHead}"]`, { timeout: 10000 });
  await page.waitForTimeout(400);
  return { context, page, errs };
}

for (const cfg of [
  { name: "dark-1920", theme: "dark", width: 1920, height: 1080, dpr: 1, fullDrive: true },
  { name: "light-1920", theme: "light", width: 1920, height: 1080, dpr: 1, fullDrive: false },
  { name: "dark-3200", theme: "dark", width: 3200, height: 1800, dpr: 1.2, fullDrive: false },
  { name: "light-3200", theme: "light", width: 3200, height: 1800, dpr: 1.2, fullDrive: true },
]) {
  test(`G3 Playwright (${cfg.name}): "asked by 3 lanes" chip, note box, and "Send N answers + note"`, { timeout: 240_000 }, async (t) => {
    if (unavailable) { t.skip(unavailable); return; }
    resetFixture();
    const { context, page, errs } = await openDesk(cfg, t);
    try {
      // 1. "asked by 3 lanes" chip on the cross-lane G1 grouped card, with lane list in title=; absent on 1-lane cards.
      const chip = page.locator(`[data-testid="boring-decision-asked-by-${fixtureIds.capHead}"]`);
      assert.equal(await chip.textContent(), "asked by 3 lanes");
      assert.equal(await chip.getAttribute("title"), "@import, @ux, @core-2");
      assert.equal(await page.locator(`[data-testid="boring-decision-asked-by-${fixtureIds.desk1}"]`).count(), 0);

      // 2. The batch bar only exists once an answer is queued (needs-collapse): stage capHead's lean first. Note box sits beside Send with matching control geometry and zero bar overflow.
      assert.equal(await page.locator('[data-testid="boring-decision-bar"]').count(), 0, "no bar before an answer is queued");
      await page.locator(`[data-testid="boring-decision-lean-${fixtureIds.capHead}"]`).click();
      const noteInput = page.locator('[data-testid="boring-decision-note-input"]');
      const sendBtn = page.locator('[data-testid="boring-decision-send-btn"]');
      assert.equal(await noteInput.getAttribute("placeholder"), "Note to all…");
      const barGeo = await page.evaluate((capId) => {
        const bar = document.querySelector('[data-testid="boring-decision-bar"]');
        const note = document.querySelector('[data-testid="boring-decision-note-input"]').getBoundingClientRect();
        const send = document.querySelector('[data-testid="boring-decision-send-btn"]').getBoundingClientRect();
        const chipEl = document.querySelector(`[data-testid="boring-decision-asked-by-${capId}"]`).getBoundingClientRect();
        return {
          barOverflow: bar.scrollWidth > bar.clientWidth + 1,
          noteRight: note.right,
          sendLeft: send.left,
          topDelta: Math.abs(note.top - send.top),
          heightDelta: Math.abs(note.height - send.height),
          noteWidth: note.width,
          chipWidth: chipEl.width,
          chipHeight: chipEl.height,
        };
      }, fixtureIds.capHead);
      assert.equal(barGeo.barOverflow, false, `Send bar does not overflow horizontally (${JSON.stringify(barGeo)})`);
      assert.ok(barGeo.noteRight <= barGeo.sendLeft, `note box sits left of Send (${JSON.stringify(barGeo)})`);
      assert.ok(barGeo.topDelta <= 2 && barGeo.heightDelta <= 2, `note box aligns with Send height/top (${JSON.stringify(barGeo)})`);
      assert.ok(barGeo.noteWidth >= 160, `note box keeps a readable width (${barGeo.noteWidth})`);
      assert.ok(barGeo.chipWidth > 60 && barGeo.chipHeight >= 14, `asked-by chip renders visibly (${JSON.stringify(barGeo)})`);

      // 3. Stage 1 answer + note -> "Send 1 answer + note", then stage 3 more -> "Send 4 answers + note".
      const sharedNote = "Hold merges until CI smoke is green";
      assert.equal(await sendBtn.textContent(), "Send 1 answer");
      await noteInput.fill(sharedNote);
      assert.equal(await sendBtn.textContent(), "Send 1 answer + note");

      await page.locator(`[data-testid="boring-decision-lean-${fixtureIds.desk1}"]`).click();
      await page.locator(`[data-testid="boring-decision-lean-${fixtureIds.desk2}"]`).click();
      await page.locator(`[data-testid="boring-decision-input-${fixtureIds.deskDead}"]`).fill("docs/ux-review-g3");
      assert.equal(await sendBtn.textContent(), "Send 4 answers + note");

      await saveShot(page, `${cfg.name}-staged-note.png`);

      if (cfg.fullDrive) {
        // 4. Undo preserves both staged selections and the note text.
        await sendBtn.click();
        await page.waitForSelector('[data-testid="boring-decision-undo-btn"]', { timeout: 2000 });
        assert.match(await page.locator('[data-testid="boring-decision-undo-msg"]').textContent(), /Sending 4 answers \+ note in \ds/);
        await page.locator('[data-testid="boring-decision-undo-btn"]').click();
        assert.equal(sends.length, 0, "Undo prevented dispatch");
        assert.equal(await noteInput.inputValue(), sharedNote, "Undo preserved the note");
        assert.equal(await sendBtn.textContent(), "Send 4 answers + note");

        // 5. Send now -> 3 cap askers get 1 prompt each, and rn-desk-ld gets 1 bundled prompt for desk1 + desk2 + deskDead fallback!
        await sendBtn.click();
        await page.locator('[data-testid="boring-decision-send-now-btn"]').click();
        await page.waitForSelector('[data-testid="boring-decision-banner"]', { timeout: 5000 });
        assert.equal(await page.locator('[data-testid="boring-decision-banner"]').textContent(), "Sent 4 answers + note.");
        assert.equal(await noteInput.inputValue(), "", "successful send clears the note input");

        // 4 recipients total: rn-imp-ld, rn-ux-ld, rn-core2-ld (from capHead), and rn-desk-ld (3 bundled answers).
        assert.equal(sends.length, 4);
        assert.deepEqual(sends.map((s) => s.id), ["rn-imp-ld", "rn-ux-ld", "rn-core2-ld", "rn-desk-ld"]);
        const deskBundle = sends.find((s) => s.id === "rn-desk-ld").text;
        assert.match(deskBundle, /^\[Decision Desk\] .* answered 3 needs-you\./);
        assert.ok(deskBundle.includes(`Decision ${fixtureIds.desk1}`));
        assert.ok(deskBundle.includes(`Decision ${fixtureIds.desk2}`));
        assert.ok(deskBundle.includes(`Decision ${fixtureIds.deskDead}`));
        assert.match(deskBundle, /the asker is no longer live/);
        assert.ok(deskBundle.includes("docs/ux-review-g3"));
        for (const s of sends) {
          assert.equal((s.text.match(/^Note for all:$/gm) ?? []).length, 1, `note shown once in prompt to ${s.id}`);
          assert.ok(s.text.includes(sharedNote));
        }

        await saveShot(page, `${cfg.name}-after-send.png`);
      }

      assert.deepEqual(errs, [], `zero pageerrors: ${errs.join("; ")}`);
    } finally {
      await closeContext(context);
    }
  });
}

test("G3 Playwright: a failed recipient bundle keeps all of its items staged and preserves the note for retry", { timeout: 240_000 }, async (t) => {
  if (unavailable) { t.skip(unavailable); return; }
  resetFixture();
  failRecipients = new Set(["rn-quests-ld"]);
  const { context, page, errs } = await openDesk({ theme: "dark", width: 1920, height: 1080, dpr: 1 }, t);
  try {
    await page.locator(`[data-testid="boring-decision-lean-${fixtureIds.q1}"]`).click();
    await page.locator(`[data-testid="boring-decision-lean-${fixtureIds.q2}"]`).click();
    const noteInput = page.locator('[data-testid="boring-decision-note-input"]');
    const sendBtn = page.locator('[data-testid="boring-decision-send-btn"]');
    await noteInput.fill("Retry once quests lead is back");
    assert.equal(await sendBtn.textContent(), "Send 2 answers + note");

    await sendBtn.click();
    await page.locator('[data-testid="boring-decision-send-now-btn"]').click();
    await page.waitForSelector('[data-testid="boring-decision-banner"]', { timeout: 5000 });

    // Both cards stay staged and the note remains in the input so the owner can retry in 1 click.
    assert.ok((await page.locator(`[data-testid="boring-decision-card-${fixtureIds.q1}"]`).getAttribute("class")).includes("staged"));
    assert.ok((await page.locator(`[data-testid="boring-decision-card-${fixtureIds.q2}"]`).getAttribute("class")).includes("staged"));
    assert.equal(await noteInput.inputValue(), "Retry once quests lead is back");
    assert.equal(await sendBtn.textContent(), "Send 2 answers + note");
    assert.deepEqual(errs, []);
  } finally {
    await closeContext(context);
  }
});
