// U1 UI click matrix (docs/PLAN_V03_STABILIZE.md wave 4). Reuses the overlap guard's harness (env.mjs, SURFACES) and,
// for every surface, enumerates controls from the DOM (button, a, input, select, textarea, role=button/tab/menuitem...,
// [aria-haspopup], [aria-expanded]) and checks:
//   hit-mismatch    the centre of a visible control does not hit-test (elementFromPoint) to the control or a descendant/ancestor
//   popover-clipped an opened popover/menu (new fixed/absolute layer after clicking a popup trigger) is not fully inside the viewport
//                   or is cut by an overflow ancestor; its own controls are hit-tested too.
// Measures the built dist/ (vite build + static server), never the dev server.
//
//   node scripts/ui-clicks.mjs [--sizes 1080,4k,mobile,1280] [--vibe fun|boring] [--themes dark,light] [--surfaces a,b] [--jobs 4] [--out scratch/ui-clicks]
//                              [--no-popovers] [--no-fail] [--rebuild]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as E from "./ui-overlap/env.mjs";
import * as O from "./ui-overlap.mjs";
import { cssRefs, tsxRefs } from "./ui-overlap/source-map.mjs";

const REPO = E.REPO_ROOT;
const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : def; };
const flag = (name) => process.argv.includes(`--${name}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SIZES = {
  "1080": { w: 1920, h: 1080, dpr: 1, label: "1920x1080" },
  "4k": { w: 3200, h: 1800, dpr: 1.2, label: "3840x2160@1.2" },
  mobile: { w: 390, h: 844, dpr: 1, label: "390x844", mobile: true },
  "1280": { w: 1280, h: 720, dpr: 1, label: "1280x720" }, // collapsed rails kick in here
};

// ── Phone cockpit surfaces (390px mounts only <PhoneCockpit />; the desktop routes in SURFACES do not exist there) ──────
const tidq = (id) => `[data-testid="${id}"]`;
const phoneLoad = async (p, q = "") => { await p.goto(`${baseUrlRef.v}/?demo=1${q}`, { waitUntil: "domcontentloaded", timeout: 30000 }); await p.locator(tidq("phone-cockpit")).waitFor({ timeout: 8000 }); await sleep(900); };
const phoneClick = async (p, id) => { await p.locator(tidq(id)).first().click({ timeout: 4000 }); await sleep(500); };
const baseUrlRef = { v: "" };
const PHONE_SURFACES = [
  { id: "phone-home", setup: (p) => phoneLoad(p) },
  { id: "phone-menu", setup: async (p) => { await phoneLoad(p); await phoneClick(p, "phone-more"); } },
  { id: "phone-overlord-chat", setup: (p) => phoneLoad(p, "&riff=1") },
  { id: "phone-riffbot-chat", setup: async (p) => { await phoneLoad(p, "&riff=1"); await phoneClick(p, "phone-tab-riffbot"); } },
  { id: "phone-riffbot-empty", setup: async (p) => { await phoneLoad(p); await phoneClick(p, "phone-tab-riffbot"); } },
  { id: "phone-menu-restart", setup: async (p) => { await phoneLoad(p); await phoneClick(p, "phone-more"); await phoneClick(p, "phone-restart-btn"); } },
  { id: "phone-buddy", setup: async (p) => { await phoneLoad(p, "&riff=1"); await phoneClick(p, "phone-more"); await p.locator('[data-testid^="phone-lane-"]').first().click({ timeout: 4000 }); await sleep(700); } },
];

// Both states of each rail (idea-47: collapsed vs expanded). Built on the overlap guard's own routes.
const surfById = (id) => O.SURFACES.find((x) => x.id === id).setup;
const railClick = async (p, id) => { const l = p.locator(tidq(id)).locator("visible=true").first(); await l.waitFor({ state: "visible", timeout: 4000 }); await l.click({ timeout: 4000 }); await sleep(500); };
const RAIL_SURFACES = [
  { id: "rail-sidebar-toggled-full", setup: async (p) => { await surfById("squad-full")(p); await railClick(p, "sidebar-collapse-toggle"); } },
  { id: "rail-sidebar-toggled-focus", setup: async (p) => { await surfById("focus-brainstorm")(p); await railClick(p, "sidebar-collapse-toggle"); } },
  { id: "rail-pin-toggled-focus", setup: async (p) => { await surfById("focus-brainstorm")(p); await railClick(p, "pin-rail-collapse-toggle"); } },
  { id: "rail-both-toggled-focus", setup: async (p) => { await surfById("focus-brainstorm")(p); await railClick(p, "sidebar-collapse-toggle"); await railClick(p, "pin-rail-collapse-toggle"); } },
  { id: "rail-sidebar-toggled-hub", setup: async (p) => { await surfById("hub")(p); await railClick(p, "sidebar-collapse-toggle"); } },
];

// Boring Mode (data-vibe=boring) replaces the whole desktop shell, so the fun-mode routes above do not exist there: use its own entry points.
const boringClick = async (p, id) => { await p.locator(tidq(id)).first().click({ timeout: 4000 }); await sleep(600); };
// idea-3367: the Home shell has no sidebar rows (boring-conv-*, boring-core-*, boring-desk-toggle, boring-project-header-*): reach each
// route by its URL (parseUrlState in src/CommandPalette.tsx: team / slot / lane / role), then wait for the shell.
const boringRoute = async (p, query, ready = "boring-app") => { await p.goto(`${baseUrlRef.v}/?demo=1&${query}`, { waitUntil: "domcontentloaded", timeout: 30000 }); await p.locator(tidq(ready)).first().waitFor({ timeout: 10000 }); await sleep(900); };
// Usage / Settings live in .station-secondary: hidden until the More menu opens at narrow container widths, inline when wide.
const boringSecondary = async (p, id) => {
  const t = p.locator(tidq(id)).first();
  if (!(await t.isVisible().catch(() => false))) await p.locator('[data-testid="boring-app"] .station-more-trigger').first().click({ timeout: 4000 });
  await t.click({ timeout: 4000 }); await sleep(600);
};
const boringLaneTab = async (p, tab) => { await boringRoute(p, "team=vibesquad&lane=ui-bois", "boring-top-lead"); await boringClick(p, tab); };
const BORING_SURFACES = [
  { id: "boring-home", setup: async () => {} },
  { id: "boring-lead", setup: (p) => boringLaneTab(p, "boring-top-lead") },
  { id: "boring-brainstorm", setup: (p) => boringLaneTab(p, "boring-top-brainstorm") },
  { id: "boring-overview", setup: (p) => boringRoute(p, "team=vibesquad", "boring-overview-tabs") },
  { id: "boring-overlord", setup: (p) => boringRoute(p, "team=vibesquad&slot=overlord", "boring-chat-column") },
  { id: "boring-riffbot", setup: (p) => boringRoute(p, "team=vibesquad&slot=riffbot", "boring-chat-column") },
  { id: "boring-bugs", setup: (p) => boringRoute(p, "team=vibesquad&slot=bugs", "boring-chat-column") },
  ...[["boring-usage", "boring-usage-btn"], ["boring-settings", "boring-settings-btn"]].map(([id, t]) => ({ id, setup: (p) => boringSecondary(p, t) })),
];

// @Dra seat fix H2: the mock station (?mock) at every size (desktop and phone), backed by a routed mock-artifacts API so a
// seat-written v1 lands. mock-station-seat = script-less preview with the "Run it" bar; mock-station-run = after "Run it".
const MOCK_SEAT_HTML = '<!doctype html><html><body><h1 id="m">Seat mock</h1><button type="button">Inside</button><script>document.getElementById("m").textContent="SCRIPT RAN"</script></body></html>';
const mockArtifactsRoute = async (route) => {
  const u = new URL(route.request().url());
  const json = (body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, ...body }) });
  const v1 = { version: 1, title: "Seat mock", createdAt: "2026-12-19T00:00:00.000Z", createdBy: "seat" };
  if (u.pathname.endsWith("/from-spec")) return json({ artifactId: "ma-ui-clicks", version: 1 });
  if (u.pathname.endsWith("/versions")) return json({ versions: [v1] });
  return json({ ...v1, html: MOCK_SEAT_HTML });
};
// @Dra seat fix4 L1: the mock document's own text (inner frame), polled (srcdoc reloads on Run it). A wrong text throws, so the setup
// fails if "Run scripts" did not actually run the mock's script.
const mockFrameText = async (p, want, timeoutMs = 4000) => {
  // MockFrame's srcdoc is a fixed CSP shell; the mock itself is the nested sandboxed frame (mockFrameDoc.ts buildMockShell).
  const h1 = p.frameLocator(tidq("mock-frame")).frameLocator("iframe").locator("#m");
  const until = Date.now() + timeoutMs;
  let got;
  for (;;) {
    got = await h1.textContent({ timeout: 1000 }).catch(() => null);
    if (got === want || Date.now() > until) break;
    await sleep(150);
  }
  if (got !== want) throw new Error(`mock frame text: want "${want}", got ${JSON.stringify(got)}`);
};
const toMockSeat = async (p) => {
  await p.route("**/__vibesquad/mock-artifacts**", mockArtifactsRoute);
  await p.goto(`${baseUrlRef.v}/?mock=vibesquad`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await p.locator(tidq("mock-spec-input")).fill("A login card with a big Go button");
  await p.locator(tidq("mock-create")).click({ timeout: 4000 });
  await p.locator(tidq("mock-run-scripts")).waitFor({ timeout: 8000 });
  await mockFrameText(p, "Seat mock"); // script-less preview: the mock's <script> did not run
  await sleep(500);
};
const MOCK_SURFACES = [
  { id: "mock-station-seat", setup: toMockSeat },
  { id: "mock-station-run", setup: async (p) => { await toMockSeat(p); await p.locator(tidq("mock-run-scripts")).click({ timeout: 4000 }); await p.locator('[data-testid="mock-frame"][data-scripts="on"]').waitFor({ timeout: 4000 }); await mockFrameText(p, "SCRIPT RAN"); await sleep(500); } },
];

// Surfaces whose setup deliberately leaves a non-modal layer open: that layer (only) may cover the page controls behind it.
const OPEN_LAYER = { "menu-pin-tile": ".pin-menu-list", "sky-riff-open": ".sky-chat-panel", "sky-riff-landed": ".sky-chat-panel" }; // C5: at <=820px height the open sky chat overlays the dimmed floor by design

// ── In-page probes (function expressions, evaluated with JSON args) ──────────────────────────
const PROBES = String.raw`(() => {
  const vw = innerWidth, vh = innerHeight;
  const CONTROLS = 'button,a[href],input:not([type=hidden]),select,textarea,summary,[role=button],[role=tab],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=option],[role=switch],[role=checkbox],[role=radio],[aria-haspopup],[tabindex]:not([tabindex="-1"])';
  const cs = (el) => getComputedStyle(el);
  const visible = (el) => {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const s = cs(n);
      if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse' || parseFloat(s.opacity) === 0) return false;
    }
    // Content of a closed <details> is not rendered (only its first summary is).
    for (let d = el.closest('details:not([open])'); d; d = d.parentElement && d.parentElement.closest('details:not([open])')) {
      const sum = d.querySelector(':scope > summary');
      if (!(sum && (sum === el || sum.contains(el)))) return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const path = (el) => {
    const parts = [];
    for (let n = el, d = 0; n && n.nodeType === 1 && n !== document.body && d < 4; n = n.parentElement, d++) {
      let s = n.tagName.toLowerCase();
      const tid = n.getAttribute('data-testid');
      if (tid) { parts.unshift(s + '[data-testid="' + tid + '"]'); break; }
      const cls = [...n.classList].slice(0, 2);
      if (cls.length) s += '.' + cls.join('.');
      parts.unshift(s);
    }
    return parts.join(' > ');
  };
  const label = (el) => (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  // Containing-block parent (same walk as scripts/ui-overlap/page-audit.js cbParentOf): an absolute box is not clipped by
  // overflow on non-positioned ancestors, a fixed box only by a transformed/filtered/contain:paint ancestor.
  const cbParent = (n) => {
    const pos = cs(n).position;
    if (pos === 'fixed') {
      for (let a = n.parentElement; a && a !== document.documentElement; a = a.parentElement) {
        const s = cs(a);
        if (s.transform !== 'none' || s.filter !== 'none' || s.contain.includes('paint') || /transform|filter/.test(s.willChange)) return a;
      }
      return null;
    }
    if (pos === 'absolute') return n.offsetParent;
    return n.parentElement;
  };
  // Region of the page the element can actually show in: viewport intersected with every overflow-clipping containing block.
  const clipRect = (el) => {
    let l = 0, t = 0, r = vw, b = vh;
    for (let n = cbParent(el); n && n !== document.documentElement && n !== document.body; n = cbParent(n)) {
      const s = cs(n);
      const clips = (v) => v !== 'visible';
      if (clips(s.overflowX) || clips(s.overflowY) || s.contain.includes('paint') || s.clipPath !== 'none') {
        const nr = n.getBoundingClientRect();
        if (clips(s.overflowX) || s.contain.includes('paint')) { l = Math.max(l, nr.left); r = Math.min(r, nr.right); }
        if (clips(s.overflowY) || s.contain.includes('paint')) { t = Math.max(t, nr.top); b = Math.min(b, nr.bottom); }
      }
    }
    return { l, t, r, b };
  };
  // Only deliberately opened modal layers may cover a control without it being a bug. Menus/popovers are NOT exempt:
  // a popover covering the page controls it sits next to is exactly what this probe exists to catch.
  const OVERLAY = '.modal-back,.modal,[role=dialog],[aria-modal=true],.phone-drawer,[data-testid=settings-pane],[data-testid=command-palette],[data-testid=diagnostics-modal]';
  const dup = (el) => [el.tagName.toLowerCase(), el.id, el.getAttribute('data-testid')].join('|');
  const GRID = [[0.5, 0.5], [0.2, 0.2], [0.8, 0.2], [0.2, 0.8], [0.8, 0.8]];
  // Hit-test a 5-point inset grid (centre + four inset corners) of each visible control. Points outside the clip region
  // (scrolled away) or the viewport are skipped; a control with no point on screen is skipped.
  const hitTest = (rootEls, allowSel) => {
    const out = [];
    const seen = new Set();
    let n = 0;
    const pool = rootEls ? rootEls.flatMap((r) => [r, ...r.querySelectorAll(CONTROLS)].filter((e) => e.matches(CONTROLS))) : [...document.querySelectorAll(CONTROLS)];
    for (const el of pool) {
      if (seen.has(el)) continue; seen.add(el);
      if (!visible(el)) continue;
      if (el.closest('[inert]')) continue;
      const s = cs(el);
      if (s.pointerEvents === 'none') continue;
      const r = el.getBoundingClientRect();
      if (el.matches('input[type=checkbox],input[type=radio],input[type=file],input[type=range]') && r.width < 4) continue; // visually hidden native inputs behind a label
      const c = clipRect(el);
      let tested = 0, bad = null;
      for (const [fx, fy] of GRID) {
        const x = r.left + r.width * fx, y = r.top + r.height * fy;
        if (x < c.l || x > c.r || y < c.t || y > c.b || x < 0 || y < 0 || x >= vw - 1 || y >= vh - 1) continue; // 1px margin: elementFromPoint returns null on the last viewport pixel
        tested++;
        const t = document.elementFromPoint(x, y);
        if (t && (el === t || el.contains(t))) continue;
        if (t) {
          const ov = t.closest(allowSel ? OVERLAY + "," + allowSel : OVERLAY); if (ov && !ov.contains(el)) continue;
          // Phone drawer's dismiss backdrop intentionally covers controls behind it so outside taps close the drawer instead of
          // pressing underneath (test/phone-menu-v2-e2e.test.mjs). Still flag it if it ever covers the drawer itself or the open More button.
          if (t.matches('.phone-drawer-backdrop') && !el.closest('.phone-drawer, .phone-more.is-open')) continue;
          // a wrapping label legitimately receives the click for its input
          if (el.matches('input') && t.closest('label') && t.closest('label') === el.closest('label')) continue;
          if (t.closest('label') && t.closest('label').control === el) continue;
        }
        bad = { t, x, y }; break;
      }
      if (!tested) continue;
      n++;
      if (!bad) continue;
      const t = bad.t;
      out.push({
        selector: path(el), tag: el.tagName.toLowerCase(), text: label(el), classes: [...el.classList],
        box: { x: r.left, y: r.top, w: r.width, h: r.height }, at: [Math.round(bad.x), Math.round(bad.y)],
        other: t ? { selector: path(t), classes: [...t.classList], text: label(t) } : null,
      });
    }
    return { hits: out, count: n };
  };
  // Popup triggers: things that declare they open a layer.
  const triggers = () => {
    // Layout toggles (rail/sidebar collapse) and filter chips do not open a popover; they only reflow the page.
    const els = [...document.querySelectorAll('[aria-haspopup],[aria-expanded]:not([aria-expanded=true]),button[class*=menu],button[class*=more],[data-testid*=menu],[data-testid*=more-toggle]')];
    const seen = new Set(), out = [], ord = {};
    for (const el of els) {
      if (seen.has(el) || !visible(el) || !el.matches('button,[role=button],summary,[aria-haspopup],a[href]')) continue;
      if (el.closest('[inert]') || /collapse|chip/i.test((el.getAttribute('data-testid') || '') + ' ' + (el.getAttribute('class') || ''))) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const r = el.getBoundingClientRect();
      const c = clipRect(el);
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      if (cx < c.l || cx > c.r || cy < c.t || cy > c.b || cx < 0 || cy < 0 || cx >= vw || cy >= vh) continue;
      const t = document.elementFromPoint(cx, cy);
      if (!t || !(el === t || el.contains(t))) continue;
      seen.add(el);
      const k = dup(el) + '|' + label(el);
      ord[k] = (ord[k] ?? 0) + 1;
      out.push({ idx: seen.size - 1, sel: path(el), text: label(el), cx, cy, key: k + '#' + ord[k] });
    }
    return out;
  };
  const snapshot = () => { window.__u1seen = new WeakSet(); for (const el of document.body.querySelectorAll('*')) if (visible(el)) window.__u1seen.add(el); };
  // After clicking a trigger: new visible layers (fixed/absolute/role menu|dialog|listbox, or a static/relative box whose class
  // reads as a popover/menu, e.g. .brainstorm-inbox-popover). Big static wrappers are not dropped: new layers inside them are found.
  const POPLIKE = /popover|menu|dropdown|flyout|listbox|tooltip|picker/i;
  const isLayer = (el) => { const p = cs(el).position; return p === 'fixed' || p === 'absolute' || /^(menu|listbox|dialog|tooltip|alertdialog)$/.test(el.getAttribute('role') || ''); };
  const popovers = () => {
    const roots = [];
    for (const el of document.body.querySelectorAll('*')) {
      if (window.__u1seen.has(el) || !visible(el)) continue;
      if (el.parentElement && el.parentElement !== document.body && !window.__u1seen.has(el.parentElement)) continue;
      roots.push(el);
    }
    const cand = new Set();
    for (const root of roots) {
      if (isLayer(root) || POPLIKE.test(root.getAttribute('class') || '')) { cand.add(root); continue; }
      for (const d of root.querySelectorAll('*')) if (!window.__u1seen.has(d) && visible(d) && (isLayer(d) || POPLIKE.test(d.getAttribute('class') || ''))) cand.add(d);
    }
    const tops = [...cand].filter((e) => ![...cand].some((o) => o !== e && o.contains(e)));
    const out = [];
    for (const el of tops) {
      const r = el.getBoundingClientRect();
      if (r.width < 24 || r.height < 16) continue;
      const c = clipRect(el);
      const tol = 1;
      const issues = [];
      if (r.left < -tol || r.top < -tol || r.right > vw + tol || r.bottom > vh + tol) issues.push('outside-viewport');
      if (r.left < c.l - tol || r.top < c.t - tol || r.right > c.r + tol || r.bottom > c.b + tol) {
        if (!issues.length || c.l > 0 || c.t > 0 || c.r < vw || c.b < vh) issues.push('cut-by-overflow-ancestor');
      }
      const ht = hitTest([el]);
      out.push({ selector: path(el), classes: [...el.classList], text: label(el), box: { x: r.left, y: r.top, w: r.width, h: r.height }, issues, hits: ht.hits, count: ht.count, ctl: ht.count });
    }
    return out;
  };
  return { hitTest, triggers, snapshot, popovers };
})()`;

async function probe(page, expr) { return page.evaluate(`(() => { const P = window.__u1 ?? (window.__u1 = ${PROBES}); return (${expr}); })()`); }

// Page state that a stray Escape can change: the app's Escape listener navigates home and collapses the sidebar to the rail.
const stateSig = (page) => page.evaluate("`${location.pathname}${location.hash}|${Math.round(document.querySelector('.sidebar')?.getBoundingClientRect().width ?? -1)}`").catch(() => "?");

// Close only the open layer: one Escape, a second only while a popover is still open and the page state did not drift
// (a second Escape on a closed layer reaches App.tsx enterSquadsHome and collapses the sidebar).
async function closeLayers(page, sig) {
  await page.keyboard.press("Escape").catch(() => {});
  await sleep(120);
  if ((await stateSig(page)) === sig && (await probe(page, "P.popovers().length").catch(() => 0)) > 0) {
    await page.keyboard.press("Escape").catch(() => {});
    await sleep(120);
  }
}

const ALL_SURFACES = () => [...O.SURFACES, ...RAIL_SURFACES, ...PHONE_SURFACES, ...BORING_SURFACES, ...MOCK_SURFACES];

export async function run(env = E) {
  const sizeIds = arg("sizes", "1080,4k,mobile,1280").split(",");
  const themes = arg("themes", "dark,light").split(",");
  const vibe = arg("vibe", "fun");
  const only = arg("surfaces", "").split(",").filter(Boolean);
  const maxTrig = Number(arg("max-triggers", "400"));
  const outDir = path.resolve(REPO, arg("out", "scratch/ui-clicks"));
  fs.mkdirSync(outDir, { recursive: true });
  const known = new Set(ALL_SURFACES().map((x) => x.id));
  const unknown = only.filter((id) => !known.has(id));
  if (unknown.length) throw new Error(`unknown --surfaces ${unknown.join(",")}; known: ${[...known].join(", ")}`);
  if (flag("rebuild")) process.env.UI_OVERLAP_REBUILD = "1";
  const pw = env.resolvePlaywright({ npx: true });
  const exe = env.findBrowser();
  if (!pw || !exe) throw new Error(!pw ? E.PLAYWRIGHT_MISSING : "No Edge/Chrome found (set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH)");
  await env.ensureDist();
  const { server, baseUrl } = await env.serveDist();
  O.setBase(baseUrl);
  baseUrlRef.v = baseUrl;
  const browser = await pw.chromium.launch({ executablePath: exe, headless: true });

  const uniq = new Map();
  const stats = {}; // combo -> { controls, popovers, mismatch:Set, clipped:Set, failedSurfaces, triggersSkipped, triggers, surfaces }
  const surfaceFailures = [];
  let crashCount = 0; // A renderer crash also forces the next surface to get a new context.
  const RECYCLE_EVERY = Number(arg("recycle-every", "6"));
  let controls = 0, popoversSeen = 0, triggersTotal = 0, triggersSkipped = 0;
  const t0 = Date.now();
  const record = (combo, surface, kind, h, extra = {}) => {
    const key = `${kind}|${h.selector}|${h.other?.selector ?? ""}|${extra.popover ?? ""}`;
    let u = uniq.get(key);
    if (!u) { u = { kind, selector: h.selector, classes: h.classes ?? [], text: h.text, other: h.other ?? null, detail: extra.detail ?? "", trigger: extra.trigger ?? null, popover: extra.popover ?? null, occurrences: [] }; uniq.set(key, u); }
    if (!u.occurrences.some((o) => o.combo === combo && o.surface === surface)) u.occurrences.push({ combo, surface });
    stats[combo][kind === "hit-mismatch" ? "mismatch" : "clipped"].add(key);
  };
  const failSurface = (combo, surface, phase, error) => {
    let reason = String(error?.message ?? error).split("\n")[0].slice(0, 140);
    if (/crash/i.test(reason)) {
      reason = `RENDERER CRASH: ${reason}`;
      crashCount++;
    }
    surfaceFailures.push({ surface, combo, phase, reason });
    stats[combo].failedSurfaces++;
    process.stderr.write(`  FAIL ${surface} ${combo}: ${phase} failed: ${reason}\n`);
  };

  try {
    // idea-967: size x theme combos are independent (own context, own stats key) and the run is dominated by fixed sleeps, so a serial
    // run of all four sizes outlasts a ~10 min caller cap (which kills the browser mid-run: "browser has been closed"). Run them in a small pool.
    const comboList = [];
    for (const sid of sizeIds) { if (!SIZES[sid]) throw new Error(`unknown size ${sid}`); for (const theme of themes) comboList.push({ sid, theme }); }
    const runCombo = async ({ sid, theme }) => {
      const size = SIZES[sid];
      {
        const combo = `${sid}/${theme}${vibe === "fun" ? "" : `/${vibe}`}`;
        stats[combo] = { controls: 0, popovers: 0, mismatch: new Set(), clipped: new Set(), failedSurfaces: 0, triggers: 0, triggersSkipped: 0, surfaces: 0 };
        const st = stats[combo];
        // M1: one long-lived headless context crashes the renderer after ~10 min, so recycle it every RECYCLE_EVERY surfaces (and after a crash).
        let ctx, page, sinceRecycle = 0, seenCrash = crashCount;
        const open = async () => {
          if (ctx) await ctx.close().catch(() => {});
          ctx = await browser.newContext({ viewport: { width: size.w, height: size.h }, deviceScaleFactor: size.dpr, colorScheme: theme, ...(size.mobile ? { hasTouch: true } : {}) });
          await env.installRoutes(ctx);
          // The app derives <html data-vibe> from the app.vibe pref (src/prefs.ts), so seed that, not the attribute.
          // Their known-hit lists were made on the old look, so that stays the default here; --skin new checks the new one.
          await ctx.addInitScript(`try { localStorage.setItem("vs.skin", "${arg("skin", "old") === "new" ? "final-mock" : "off"}"); } catch {}`);
          await ctx.addInitScript(`try { localStorage.setItem("vs.vibeMigratedNormal", "1"); const p = JSON.parse(localStorage.getItem("vs.prefs.v1") || "{}"); localStorage.setItem("vs.prefs.v1", JSON.stringify({ ...p, "app.vibe": ${JSON.stringify(vibe)} })); } catch {}`); // B9: Normal is the default, so seed fun explicitly too
          await ctx.addInitScript(`try { localStorage.setItem("vs.vibePicked", "1"); } catch {}`);
          page = await ctx.newPage();
          sinceRecycle = 0; seenCrash = crashCount;
        };
        await open();
        // Rail/menu state persists in storage between surfaces (a probe click can collapse a rail): every setup starts from a clean app.
        // Condition-based replacement for the old fixed 1.5s: the app shell is up (sidebar toggle or Normal root), fonts are loaded and two frames have painted.
        const appReady = async (pg) => {
          await pg.locator('[data-testid="sidebar-collapse-toggle"], [data-testid="boring-app"]').first().waitFor({ state: "visible", timeout: 10000 });
          await pg.evaluate(() => document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))));
        };
        const fresh = async () => {
          await page.goto(`${baseUrl}/?demo=1`, { waitUntil: "domcontentloaded", timeout: 30000 });
          await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem("vs.vibePicked", "1"); }); // vibePicked: never hit the first-launch Normal/Psycho picker
          if (!size.mobile) { await page.goto(`${baseUrl}/?demo=1`, { waitUntil: "domcontentloaded", timeout: 30000 }); await appReady(page); }
        };
        for (const surf of size.mobile ? [...PHONE_SURFACES, ...MOCK_SURFACES] : vibe === "boring" ? BORING_SURFACES : [...O.SURFACES, ...RAIL_SURFACES, ...MOCK_SURFACES]) {
          if (only.length && !only.includes(surf.id)) continue;
          if (crashCount !== seenCrash || sinceRecycle >= RECYCLE_EVERY) await open();
          sinceRecycle++;
          st.surfaces++;
          // Below ~1300px the rails start collapsed and hide the controls some setups click (pin-team rows, footer buttons): when a
          // setup cannot find its target, expand the collapsed rails (as a user would) and rerun the setup. Rail-toggle surfaces never need this.
          const setup = async () => {
            await fresh();
            try { await surf.setup(page); } catch (e) {
              if (size.mobile) throw e;
              for (let i = 0; i < 3; i++) await page.locator('[data-testid$="collapse-toggle"][aria-expanded="false"]').locator("visible=true").first().click({ timeout: 1500 }).catch(() => {});
              await sleep(400);
              await surf.setup(page);
            }
            await page.evaluate("delete window.__u1");
          };
          const redo = async () => {
            try {
              await setup();
              return true;
            } catch (e) {
              failSurface(combo, surf.id, "setup", e);
              return false;
            }
          };
          if (!(await redo())) {
            if (surf.after) await surf.after(page).catch(() => {});
            continue;
          }
          try {
            const base = await probe(page, `P.hitTest(null, ${JSON.stringify(OPEN_LAYER[surf.id] ?? "")})`);
            controls += base.count; st.controls += base.count;
            for (const h of base.hits) record(combo, surf.id, "hit-mismatch", h, { detail: `point ${h.at} hits ${h.other?.selector ?? "nothing"}` });
            if (!flag("no-popovers")) {
              const trigs = await probe(page, "P.triggers()");
              triggersTotal += trigs.length; st.triggers += trigs.length;
              const sig = (await probe(page, "P.hitTest(null).count"));
              const toRun = trigs.slice(0, maxTrig);
              if (trigs.length > toRun.length) { triggersSkipped += trigs.length - toRun.length; st.triggersSkipped += trigs.length - toRun.length; }
              for (const t of toRun) {
                // Re-find by key: layout may have shifted since enumeration. A still-missing trigger after a clean redo counts as skipped.
                let cur = (await probe(page, "P.triggers()")).find((x) => x.key === t.key);
                if (!cur) {
                  if (!(await redo())) break;
                  cur = (await probe(page, "P.triggers()")).find((x) => x.key === t.key);
                }
                if (!cur) { triggersSkipped++; st.triggersSkipped++; process.stderr.write(`  trigger gone ${surf.id} ${combo}: ${t.sel} "${t.text}"\n`); continue; }
                await probe(page, "P.snapshot()");
                const pageSig = await stateSig(page);
                await page.mouse.click(cur.cx, cur.cy);
                await sleep(250);
                // The sky chat swings in over ~1-4s: judge it once landed = no .is-slam-fx class and no --slam-* vars left (same condition as ui-overlap toSkyRiff). A trigger that opens no sky panel falls through at once.
                if (/sky/.test(t.sel)) await page.waitForFunction(() => !document.querySelector(".sky-chat-panel.is-slam-fx") && !/--slam-(swing|body-a)/.test(document.querySelector(".sky-zones")?.style.cssText ?? ""), null, { timeout: 8000 }).catch(() => {});
                const pops = await probe(page, "P.popovers()");
                for (const p of pops) {
                  popoversSeen++; st.popovers++;
                  controls += p.ctl; st.controls += p.ctl;
                  for (const i of p.issues) record(combo, surf.id, `popover-${i === "outside-viewport" ? "offscreen" : "clipped"}`, { selector: p.selector, classes: p.classes, text: p.text }, { trigger: `${t.sel} "${t.text}"`, popover: p.selector, detail: `box ${Math.round(p.box.x)},${Math.round(p.box.y)} ${Math.round(p.box.w)}x${Math.round(p.box.h)} vs ${size.w}x${size.h}: ${i}` });
                  for (const h of p.hits) record(combo, surf.id, "hit-mismatch", h, { trigger: `${t.sel} "${t.text}"`, popover: p.selector, detail: `in popover; point ${h.at} hits ${h.other?.selector ?? "nothing"}` });
                }
                await closeLayers(page, pageSig);
                const after = await probe(page, "P.hitTest(null).count").catch(() => -1);
                // Re-run setup when the route/sidebar state drifted (or the control count did), so the next trigger is never measured on a collapsed rail.
                if ((after !== sig || (await stateSig(page)) !== pageSig) && !(await redo())) break;
              }
            }
          } catch (e) {
            failSurface(combo, surf.id, "probe", e);
          }
          process.stderr.write(`  ${surf.id} ${combo}: ${st.mismatch.size} mismatch, ${st.clipped.size} clipped so far\n`);
          if (surf.after) await surf.after(page).catch(() => {});
        }
        await ctx.close();
      }
    };
    const jobs = Math.max(1, Math.min(Number(arg("jobs", "4")), comboList.length));
    let next = 0, failure = null;
    await Promise.all(Array.from({ length: jobs }, async () => {
      while (!failure && next < comboList.length) {
        try { await runCombo(comboList[next++]); } catch (e) { failure ??= e; }
      }
    }));
    if (failure) throw failure;
  } finally {
    await browser.close();
    server.close();
  }

  const hits = [...uniq.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.selector.localeCompare(b.selector));
  hits.forEach((h, i) => { h.id = i + 1; h.cssRefs = cssRefs([...h.classes, ...(h.other?.classes ?? [])]); h.srcRefs = tsxRefs(h.selector, h.classes); });
  const perCombo = Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, { controls: v.controls, popovers: v.popovers, triggers: v.triggers, mismatch: v.mismatch.size, clipped: v.clipped.size, failedSurfaces: v.failedSurfaces, triggersSkipped: v.triggersSkipped, surfaces: v.surfaces }]));
  const pass = hits.length === 0 && surfaceFailures.length === 0 && triggersSkipped === 0 && controls > 0;
  const report = { generatedAt: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000), vibe, surfaces: only, controls, popoversSeen, triggersTotal, triggersSkipped, perCombo, total: hits.length, surfaceFailures, pass, hits };
  const tag = only.length ? `-${only.join("+").slice(0, 60)}` : "";
  const base = `report${tag}-${sizeIds.join("+")}-${themes.join("+")}${vibe === "fun" ? "" : `-${vibe}`}`;
  fs.writeFileSync(path.join(outDir, `${base}.json`), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(outDir, `${base}.md`), renderMd(report));
  fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(outDir, "report.md"), renderMd(report));
  return report;
}

function renderMd(r) {
  const L = ["# UI click matrix", "", `Generated ${r.generatedAt} in ${r.seconds}s (vibe ${r.vibe}); ${r.controls} control hit-tests, ${r.popoversSeen} popovers opened, ${r.triggersTotal} triggers (${r.triggersSkipped} skipped).`, "", `**${r.total} unique hits; ${r.pass ? "PASS" : "FAIL"}.**`, "", "| combo | controls | popovers | triggers | mismatch | clipped | failed surfaces | skipped triggers |", "|---|---|---|---|---|---|---|---|"];
  for (const [k, v] of Object.entries(r.perCombo)) L.push(`| ${k} | ${v.controls} | ${v.popovers} | ${v.triggers} | ${v.mismatch} | ${v.clipped} | ${v.failedSurfaces} | ${v.triggersSkipped} |`);
  L.push("", "| # | control | kind | combos / surfaces | source |", "|---|---|---|---|---|");
  for (const h of r.hits) {
    const refs = [...h.cssRefs, ...h.srcRefs].slice(0, 3).join("; ");
    L.push(`| ${h.id} | \`${h.selector}\`${h.text ? ` "${h.text}"` : ""} | ${h.kind}${h.popover ? " (in popover)" : ""} | ${[...new Set(h.occurrences.map((o) => o.combo))].join(", ")} @ ${[...new Set(h.occurrences.map((o) => o.surface))].join(", ")} | ${refs} |`);
    if (h.detail || h.other || h.trigger) L.push(`|  | ${h.detail}${h.other ? ` other=\`${h.other.selector}\`` : ""}${h.trigger ? ` via ${h.trigger}` : ""} | | | |`);
  }
  if (r.surfaceFailures.length) L.push("", "## Surface failures", "", ...r.surfaceFailures.map((s) => `- ${s.surface} ${s.combo}: ${s.phase} failed: ${s.reason}`));
  return L.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (flag("list-surfaces")) { console.log(ALL_SURFACES().map((x) => x.id).join("\n")); process.exit(0); }
  run()
    .then((r) => {
      console.log(`ui-clicks ${r.pass ? "PASS" : "FAIL"}: ${r.total} unique hits; ${r.controls} hit-tests, ${r.popoversSeen} popovers, ${r.triggersTotal} triggers (${r.triggersSkipped} skipped), ${r.surfaceFailures.length} failed surfaces, ${r.seconds}s`);
      for (const [k, v] of Object.entries(r.perCombo)) console.log(`  ${k}: controls=${v.controls} popovers=${v.popovers} mismatch=${v.mismatch} clipped=${v.clipped} failedSurfaces=${v.failedSurfaces} skippedTriggers=${v.triggersSkipped}`);
      console.log("report: scratch/ui-clicks/report.md");
      process.exit(!r.pass && !flag("no-fail") ? 1 : 0);
    })
    .catch((e) => { console.error(e); process.exit(2); });
}
