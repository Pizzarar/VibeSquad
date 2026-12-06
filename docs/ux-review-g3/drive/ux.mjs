// UX Reviewer drive for @desk G3 (PLAN_DESK_DD_FRICTION). Real vibesquad-api + decisions stack, stubbed grouping model.
// Usage: node docs/ux-review-g3/drive/ux.mjs <config> where config in dark-1920 light-1920 dark-3200 light-3200 narrow
import "../../../test/setup/hermetic.mjs";
import { createServer } from "node:http";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT, ensureDist, findBrowser, resolvePlaywright, browserSkipReason } from "../../../scripts/ui-overlap/env.mjs";

const OUT = path.join(REPO_ROOT, "docs/ux-review-g3");
const HOME = mkdtempSync(path.join(os.tmpdir(), "vs-uxg3-home-"));
const API_ROOT = mkdtempSync(path.join(os.tmpdir(), "vs-uxg3-root-"));
process.env.VIBESQUAD_HOME = HOME;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
const MANY = ["import", "ux", "core-2", "bor", "ade", "art", "uip", "rel"];
const TEAMS = [
  { id: "vibesquad", name: "VibeSquad", color: "#58a6ff", paths: [], lanes: [{ id: "vibesquad", name: "VibeSquad Hub", hub: true }, ...MANY.map((l) => ({ id: l, name: l.toUpperCase(), code: l })), { id: "desk", name: "Desk", code: "desk" }, { id: "bug", name: "Bugs", code: "bug" }] },
  { id: "efi", name: "Main Game Project", color: "#a371f7", paths: [], lanes: [{ id: "efi", name: "Hub", hub: true }, { id: "quests", name: "Quests", code: "quests" }, { id: "combat", name: "Combat", code: "combat" }] },
];
writeFileSync(path.join(API_ROOT, "teams.json"), JSON.stringify({ teams: TEAMS }), "utf8");
const { getLocalToken } = await import("../../../server/auth.mjs");
const { createVibesquadMiddleware } = await import("../../../server/vibesquad-api.mjs");
const dec = await import("../../../server/decisions.mjs");

const mk = (id, team, lane, role, title) => ({ id, title, status: "idle", createdAt: new Date(Date.now() - 6 * 3600e3).toISOString(), updatedAt: new Date(Date.now() - 300e3).toISOString(), labels: { team, lane, role } });
const AGENTS = [...MANY.map((l) => mk(`rn-${l}-ld`, "vibesquad", l, "lead", `${l.toUpperCase()} · Lead 1`)), mk("rn-desk-ld", "vibesquad", "desk", "lead", "Desk · Lead 3"), mk("rn-bug-ld", "vibesquad", "bug", "lead", "Bugs · Lead 1"), mk("rn-quests-ld", "efi", "quests", "lead", "Quests · Lead 2"), mk("rn-combat-ld", "efi", "combat", "lead", "Combat · Lead 1")];
const sends = [];
let slowMs = 0;
const ids = {};

function writeLog(team, entries) {
  const dir = path.join(HOME, "teams", team);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "log.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
}
function groupingModel(groups) {
  // groups: arrays of texts; every text after the first dup_of's the first
  return { async run({ prompt }) {
    const data = JSON.parse(prompt.trim().split("\n").at(-1));
    const all = [...data.items, ...data.existing];
    const headOf = new Map();
    for (const g of groups) { const head = all.find((i) => i.text === g[0])?.id; for (const t of g.slice(1)) headOf.set(t, head); }
    return { ok: true, text: JSON.stringify({ items: data.items.map((i) => ({ id: i.id, ask: i.ask || i.text, kind: i.kind || "yesno", lean: i.do || "Wait for quota reset", alts: i.alt || ["Switch reviewer pool"], dup_of: headOf.get(i.text) && headOf.get(i.text) !== i.id ? headOf.get(i.text) : null })) }) };
  } };
}
function reset() {
  sends.length = 0; slowMs = 0; dec.resetDecisionStateForTest();
  const now = Date.now(); const iso = (m) => new Date(now - m * 60e3).toISOString();
  const ny = (agent, lane, m, text, extra = {}) => ({ ts: iso(m), agent, lane, type: "needs-you", text, refs: [], ...extra });
  // many-lane group: reviewer caps across 8 VibeSquad lanes + 1 efi lane (shared topic)
  const caps = MANY.map((l, i) => ny(`rn-${l}-ld`, l, 120 - i, `${l} reviewers capped: wait for quota reset or switch reviewer pool?`, i === 0 ? { summary: "Reviewers capped across lanes: wait for quota reset?", decides: "Holds pending reviews ~45m until the reviewer pool resets", do: "Wait for quota reset", alt: ["Switch to backup reviewer pool"], kind: "yesno" } : {}));
  const capEfi = ny("rn-combat-ld", "combat", 100, "combat reviewers capped: wait for quota reset?");
  // 2-lane group: merge gate in desk + bug
  const m1 = ny("rn-desk-ld", "desk", 70, "Merge gate: hold desk-dd-g3 until the full suite is green?", { summary: "Hold desk-dd-g3 merge until the full suite is green?", decides: "Delays G3 merge by one suite run (~20m)", do: "Hold until green", alt: ["Merge now, fix forward"], kind: "yesno" });
  const m2 = ny("rn-bug-ld", "bug", 66, "Merge gate: hold bug merges until the full suite is green?");
  const solo = ny("rn-desk-ld", "desk", 55, "Show 'Note for all:' once at the end of each bundled prompt?", { summary: "Show 'Note for all:' once at the end of each bundled prompt?", decides: "Places the shared note in one block per recipient prompt", do: "Yes, once per prompt", alt: ["Repeat per item"], kind: "yesno" });
  const ans = ny("rn-desk-ld", "desk", 40, "Which screenshot directory should G3 UX captures use?", { summary: "Which screenshot directory should G3 UX captures use?", decides: "Sets where UX review captures are saved", kind: "answer" });
  const q1 = ny("rn-quests-ld", "quests", 30, "Keep daily bounty resets at 00:00 UTC?", { summary: "Keep daily bounty resets at 00:00 UTC?", decides: "Controls quest rollover schedule", do: "Keep 00:00 UTC", alt: ["Use local midnight"], kind: "yesno" });
  writeLog("vibesquad", [...caps, m1, m2, solo, ans]);
  writeLog("efi", [capEfi, q1]);
  dec.setDecisionAssistantForTest({ runModel: groupingModel([[...caps.map((c) => c.text), capEfi.text], [m1.text, m2.text]]).run, hasKey: () => true, waitMs: 2000 });
  Object.assign(ids, { cap: dec.logItemId("vibesquad", caps[0]), merge: dec.logItemId("vibesquad", m1), solo: dec.logItemId("vibesquad", solo), ans: dec.logItemId("vibesquad", ans), q1: dec.logItemId("efi", q1) });
}

const pw = resolvePlaywright({ npx: false }); const exe = findBrowser();
const why = browserSkipReason({ pw, exe }); if (why) { console.log("SKIP", why); process.exit(2); }
await ensureDist(); reset();
const backend = { async listAgents() { return AGENTS.map((a) => structuredClone(a)); }, async sendAgentPrompt(id, text) { if (slowMs) await new Promise((r) => setTimeout(r, slowMs)); sends.push({ id, text }); return { ok: true }; }, async updateAgent() {} };
const token = getLocalToken(); const api = createVibesquadMiddleware(API_ROOT, { backend }); const dist = path.join(REPO_ROOT, "dist");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const server = createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p.startsWith("/__vibesquad/")) { req.headers["x-vibesquad-token"] = token; api(req, res, () => { res.statusCode = 404; res.end(); }); return; }
  const fp = path.join(dist, p === "/" ? "index.html" : p);
  if (!existsSync(fp) || statSync(fp).isDirectory()) { res.statusCode = 404; res.end(); return; }
  res.setHeader("content-type", MIME[path.extname(fp)] ?? "application/octet-stream"); createReadStream(fp).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"] });
const T = (s) => `[data-testid="${s}"]`;

async function open(theme, width, height, dpr) {
  reset();
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: dpr, colorScheme: theme });
  await ctx.addInitScript(`try{localStorage.setItem("vs.vibePicked","1");const p=JSON.parse(localStorage.getItem("vs.prefs.v1")||"{}");localStorage.setItem("vs.prefs.v1",JSON.stringify({...p,"app.theme":"${theme}"}));}catch{}`);
  const page = await ctx.newPage(); const errs = []; page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(`${base}/?demo=`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(T("boring-decision-desk"), { timeout: 20000 });
  await page.waitForSelector(T(`boring-decision-card-${ids.cap}`), { timeout: 10000 });
  await page.waitForTimeout(500);
  return { ctx, page, errs };
}
const geo = (page) => page.evaluate(() => {
  const r = (s) => { const e = document.querySelector(`[data-testid="${s}"]`); if (!e) return null; const b = e.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), text: e.textContent?.trim().slice(0, 120), value: e.value, sw: e.scrollWidth, cw: e.clientWidth, disabled: e.disabled }; };
  const bar = document.querySelector('[data-testid="boring-decision-bar"]'); const bb = bar?.getBoundingClientRect();
  const st = bar?.querySelector(".boring-decision-bar-status"); const sb = st?.getBoundingClientRect();
  return { bar: bb && { x: Math.round(bb.x), y: Math.round(bb.y), w: Math.round(bb.width), h: Math.round(bb.height), overflow: bar.scrollWidth > bar.clientWidth + 1 }, status: sb && { x: Math.round(sb.x), y: Math.round(sb.y), w: Math.round(sb.width), h: Math.round(sb.height), text: st.textContent.trim().slice(0, 140) },
    note: r("boring-decision-note-input"), send: r("boring-decision-send-btn"), leans: document.querySelector(".boring-decision-leans-btn")?.textContent, sending: r("boring-decision-sending-msg"), undo: r("boring-decision-undo-msg"), banner: r("boring-decision-banner") };
});
async function barShot(page, name, pad = 80) {
  const b = await page.locator(T("boring-decision-bar")).boundingBox();
  await page.screenshot({ path: path.join(OUT, name), clip: { x: Math.max(0, b.x - 10), y: Math.max(0, b.y - pad), width: b.width + 20, height: b.height + pad + 10 } });
}
const log = (...a) => console.log(...a);

async function full(cfg) {
  const { theme, width, height, dpr, tag } = cfg;
  const { ctx, page, errs } = await open(theme, width, height, dpr);
  await page.screenshot({ path: path.join(OUT, `ux-${tag}-01-initial.png`) });
  for (const id of ["cap", "merge", "solo"]) {
    const c = page.locator(T(`boring-decision-asked-by-${ids[id]}`));
    log(tag, "chip", id, (await c.count()) ? JSON.stringify({ text: await c.textContent(), title: await c.getAttribute("title"), box: await c.boundingBox() }) : "none");
  }
  const g = page.locator(T(`boring-decision-grouped-${ids.cap}`)); log(tag, "grouped-chip cap", (await g.count()) ? await g.textContent() : "none");
  // card header crops
  for (const id of ["cap", "merge"]) { const card = page.locator(T(`boring-decision-card-${ids[id]}`)); await card.scrollIntoViewIfNeeded(); await card.screenshot({ path: path.join(OUT, `ux-${tag}-02-card-${id}.png`) }); }
  // hover chip: cursor + title
  await page.locator(T(`boring-decision-asked-by-${ids.cap}`)).hover();
  // empty note, nothing staged
  log(tag, "nothing-staged", JSON.stringify(await geo(page)));
  await barShot(page, `ux-${tag}-03-bar-empty.png`);
  // note only, nothing staged
  await page.locator(T("boring-decision-note-input")).fill("Hold merges until CI smoke is green");
  log(tag, "note-only-no-answers", JSON.stringify(await geo(page)));
  await barShot(page, `ux-${tag}-04-bar-note-no-answers.png`);
  await page.locator(T("boring-decision-note-input")).fill("");
  // stage answers
  await page.locator(T(`boring-decision-lean-${ids.cap}`)).click();
  await page.locator(T(`boring-decision-lean-${ids.merge}`)).click();
  await page.locator(T(`boring-decision-lean-${ids.solo}`)).click();
  await page.locator(T(`boring-decision-input-${ids.ans}`)).fill("docs/ux-review-g3");
  log(tag, "staged-empty-note", JSON.stringify(await geo(page)));
  await barShot(page, `ux-${tag}-05-bar-staged-empty-note.png`);
  await page.locator(T("boring-decision-note-input")).fill("     ");
  log(tag, "spaces-note", JSON.stringify(await geo(page)));
  await barShot(page, `ux-${tag}-06-bar-spaces-note.png`);
  const LONG = "Hold every merge until the CI smoke run on master is green again, then rebase on origin/master, rerun the full suite in the foreground and post the verdict id in your done entry; if the reviewer pool is still capped after 6:00 PM ET, switch to the backup pool and say so in the log so the other lanes do not double-book it.";
  await page.locator(T("boring-decision-note-input")).fill(LONG);
  log(tag, "long-note", JSON.stringify(await geo(page)));
  await barShot(page, `ux-${tag}-07-bar-long-note.png`);
  await page.screenshot({ path: path.join(OUT, `ux-${tag}-08-staged-long-note-full.png`) });
  // pending (undo countdown)
  await page.locator(T("boring-decision-send-btn")).click();
  await page.waitForSelector(T("boring-decision-undo-btn"));
  log(tag, "pending", JSON.stringify(await geo(page)));
  await barShot(page, `ux-${tag}-09-bar-pending.png`);
  await page.locator(T("boring-decision-undo-btn")).click();
  log(tag, "after-undo note kept", await page.locator(T("boring-decision-note-input")).inputValue() === LONG);
  // sending (slow server)
  slowMs = 1500;
  await page.locator(T("boring-decision-send-btn")).click();
  await page.locator(T("boring-decision-send-now-btn")).click();
  await page.waitForSelector(T("boring-decision-sending-msg"), { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(200);
  log(tag, "sending", JSON.stringify(await geo(page)));
  await barShot(page, `ux-${tag}-10-bar-sending.png`);
  await page.waitForSelector(T("boring-decision-banner"), { timeout: 30000 });
  await page.waitForTimeout(500);
  log(tag, "after-send", JSON.stringify(await geo(page)));
  log(tag, "sends", sends.length, JSON.stringify(sends.map((s) => s.id)), "noteOnce", sends.map((s) => (s.text.match(/^Note for all:$/gm) || []).length).join(","));
  await barShot(page, `ux-${tag}-11-bar-after-send.png`, 300);
  await page.screenshot({ path: path.join(OUT, `ux-${tag}-12-after-send-full.png`) });
  await page.locator(T("boring-decision-banner-toggle")).click(); await page.waitForTimeout(200);
  log(tag, "details", JSON.stringify(await page.evaluate(() => document.querySelector("#boring-decision-banner-details")?.textContent?.slice(0, 600))));
  await barShot(page, `ux-${tag}-12b-bar-details.png`, 300);
  log(tag, "errs", JSON.stringify(errs));
  await ctx.close();
}

async function keyboard() {
  const { ctx, page } = await open("dark", 1920, 1080, 1);
  await page.locator(T(`boring-decision-input-${ids.ans}`)).focus();
  const seq = [];
  for (let i = 0; i < 40; i++) {
    const d = await page.evaluate(() => { const a = document.activeElement; return `${a.tagName}${a.dataset?.testid ? "#" + a.dataset.testid : ""}${a.className && typeof a.className === "string" ? "." + a.className.split(" ")[0] : ""} "${(a.getAttribute("aria-label") || a.textContent || a.placeholder || "").trim().slice(0, 40)}"`; });
    seq.push(d);
    if (d.includes("boring-decision-send-btn")) break;
    await page.keyboard.press("Tab");
  }
  log("TAB from answer field:\n  " + seq.join("\n  "));
  // stage something and type into note; check shortcuts don't fire and Enter behaviour
  await page.locator(T(`boring-decision-lean-${ids.solo}`)).click();
  const url0 = page.url();
  await page.locator(T("boring-decision-note-input")).focus();
  await page.keyboard.type("j k ? / y n 1 2 Enter-test");
  const afterType = await page.evaluate(() => ({ active: document.activeElement?.dataset?.testid, val: document.activeElement?.value }));
  log("typed in note:", JSON.stringify(afterType), "url same", page.url() === url0);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  log("Enter in note -> pending?", await page.locator(T("boring-decision-undo-btn")).count(), JSON.stringify(await geo(page)));
  // focus ring visibility on note + send
  await page.locator(T("boring-decision-note-input")).focus();
  await barShot(page, "ux-kbd-dark-1920-note-focus.png");
  await page.keyboard.press("Tab");
  log("after note Tab ->", await page.evaluate(() => document.activeElement?.dataset?.testid || document.activeElement?.tagName));
  await barShot(page, "ux-kbd-dark-1920-send-focus.png");
  // Ctrl+Enter in an answer field
  await page.locator(T(`boring-decision-input-${ids.ans}`)).fill("x");
  await page.locator(T(`boring-decision-input-${ids.ans}`)).press("Enter");
  await page.waitForTimeout(200);
  log("Enter in answer field -> pending?", await page.locator(T("boring-decision-undo-btn")).count());
  await ctx.close();
}

async function dismissOnly() {
  const { ctx, page } = await open("dark", 1920, 1080, 1);
  const dismiss = page.locator(T(`boring-decision-dismiss-${ids.ans}`));
  log("dismiss btn count", await dismiss.count());
  if (await dismiss.count()) {
    await dismiss.click();
    await page.locator(T("boring-decision-note-input")).fill("Retry after lunch");
    log("dismiss-only label", JSON.stringify(await geo(page)));
    await barShot(page, "ux-dark-1920-13-dismiss-only-note.png");
    await page.locator(T("boring-decision-send-btn")).click();
    await page.locator(T("boring-decision-send-now-btn")).click();
    await page.waitForSelector(T("boring-decision-banner"), { timeout: 10000 });
    await page.waitForTimeout(300);
    log("dismiss-only after", JSON.stringify(await geo(page)));
    await barShot(page, "ux-dark-1920-14-dismiss-only-after.png", 200);
  }
  await ctx.close();
}

async function narrow() {
  for (const [w, h, theme] of [[1024, 768, "dark"], [1280, 800, "light"], [1440, 900, "dark"], [1899, 1000, "dark"], [1900, 1000, "light"]]) {
    const { ctx, page } = await open(theme, w, h, 1);
    await page.locator(T(`boring-decision-lean-${ids.cap}`)).click();
    await page.locator(T(`boring-decision-lean-${ids.solo}`)).click();
    await page.locator(T("boring-decision-note-input")).fill("Hold merges until CI smoke is green");
    log(`narrow ${w}`, JSON.stringify(await geo(page)));
    await barShot(page, `ux-narrow-${theme}-${w}-bar.png`);
    const card = page.locator(T(`boring-decision-card-${ids.cap}`)); await card.scrollIntoViewIfNeeded();
    await card.screenshot({ path: path.join(OUT, `ux-narrow-${theme}-${w}-card-cap.png`) });
    slowMs = 1500;
    await page.locator(T("boring-decision-send-btn")).click();
    await page.locator(T("boring-decision-send-now-btn")).click();
    await page.waitForTimeout(400);
    log(`narrow ${w} sending`, JSON.stringify(await geo(page)));
    await barShot(page, `ux-narrow-${theme}-${w}-sending.png`);
    await page.waitForSelector(T("boring-decision-banner"), { timeout: 30000 });
    await ctx.close();
  }
}

async function wrap() {
  for (const [w, h] of [[1280, 800], [1366, 768], [1536, 864], [1600, 900]]) {
    const { ctx, page } = await open("dark", w, h, 1);
    const row = async (label) => { const g = await geo(page); log(`wrap ${w} ${label}: barH=${g.bar.h} sendX=${g.send?.x ?? "-"} sendW=${g.send?.w ?? "-"} noteX=${g.note?.x ?? "-"} noteW=${g.note?.w ?? "-"} status="${g.status.text}"`); };
    await row("nothing-staged");
    await barShot(page, `ux-wrap-dark-${w}-a-nothing.png`);
    await page.locator(T(`boring-decision-lean-${ids.solo}`)).click();
    await row("1 staged");
    await barShot(page, `ux-wrap-dark-${w}-b-staged.png`);
    await page.locator(T("boring-decision-note-input")).fill("Hold merges until CI smoke is green");
    await row("1 staged + note");
    slowMs = 1500;
    await page.locator(T("boring-decision-send-btn")).click();
    await row("pending");
    await page.locator(T("boring-decision-send-now-btn")).click();
    await page.waitForTimeout(300);
    await row("sending");
    await page.waitForSelector(T("boring-decision-banner"), { timeout: 30000 }); await page.waitForTimeout(300);
    await row("after-send");
    await ctx.close();
  }
}
async function focusRing() {
  for (const theme of ["dark", "light"]) {
    const { ctx, page } = await open(theme, 1920, 1080, 1);
    await page.locator(T(`boring-decision-lean-${ids.solo}`)).click();
    await page.locator(T("boring-decision-note-input")).focus();
    await page.keyboard.type("x");
    await page.keyboard.press("Tab");
    const info = await page.evaluate(() => { const a = document.activeElement; const cs = getComputedStyle(a); return { id: a.dataset.testid, fv: a.matches(":focus-visible"), outline: `${cs.outlineStyle} ${cs.outlineWidth} ${cs.outlineColor} off ${cs.outlineOffset}`, bg: cs.backgroundColor, border: cs.borderColor, focusVar: getComputedStyle(document.documentElement).getPropertyValue("--focus"), accent: getComputedStyle(document.documentElement).getPropertyValue("--accent") }; });
    log("focus", theme, JSON.stringify(info));
    const b = await page.locator(T("boring-decision-send-btn")).boundingBox();
    await page.screenshot({ path: path.join(OUT, `ux-kbd-${theme}-1920-send-focus-zoom.png`), clip: { x: b.x - 340, y: b.y - 12, width: b.width + 360, height: b.height + 24 } });
    await page.keyboard.press("Shift+Tab");
    const n = await page.evaluate(() => { const a = document.activeElement; const cs = getComputedStyle(a); return { id: a.dataset.testid, fv: a.matches(":focus-visible"), outline: `${cs.outlineStyle} ${cs.outlineWidth} ${cs.outlineColor}`, border: cs.borderColor }; });
    log("focus-note", theme, JSON.stringify(n));
    await ctx.close();
  }
}
const which = process.argv[2];
if (which === "focus") { try { await focusRing(); } finally { await browser.close(); server.close(); } process.exit(0); }
if (which === "wrap") { try { await wrap(); } finally { await browser.close(); server.close(); } process.exit(0); }
try {
  if (which === "dark-1920") await full({ theme: "dark", width: 1920, height: 1080, dpr: 1, tag: "dark-1920" });
  if (which === "light-1920") await full({ theme: "light", width: 1920, height: 1080, dpr: 1, tag: "light-1920" });
  if (which === "dark-3200") await full({ theme: "dark", width: 3200, height: 1800, dpr: 1.2, tag: "dark-3200" });
  if (which === "light-3200") await full({ theme: "light", width: 3200, height: 1800, dpr: 1.2, tag: "light-3200" });
  if (which === "keyboard") await keyboard();
  if (which === "dismiss") await dismissOnly();
  if (which === "narrow") await narrow();
} finally { await browser.close(); server.close(); }
