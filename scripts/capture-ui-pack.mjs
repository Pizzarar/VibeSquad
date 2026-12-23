// Captures demo screens at 1440x900 (dark & light) into <scratch>/.ui-pack/<project>/ with manifest.json.
// Uses demo data and local static assets only (no external network).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { uiPackDir } from "../server/ui-pack.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envPath = path.join(REPO_ROOT, "scripts/ui-overlap/env.mjs");
const { findBrowser, resolvePlaywright, withBrowserSession } = await import(pathToFileURL(envPath).href);

const argVal = (prefix, fallback) => {
  const hit = process.argv.find(a => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
};

const PROJECT = argVal("--project=", "vibesquad");
const HOME_DIR = argVal("--home=", "");
const ONLY_FIRST_THREE = process.argv.includes("--first3");
const ONLY_NAMES = process.argv
  .filter(a => a.startsWith("--only="))
  .flatMap(a => a.slice(7).split(","))
  .filter(Boolean);

const OUT_DIR = uiPackDir(PROJECT, HOME_DIR ? { homeDir: HOME_DIR } : undefined);
fs.mkdirSync(OUT_DIR, { recursive: true });

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
if (!pw || !exe) {
  console.error("Missing Playwright or browser:", { pw: !!pw, exe });
  process.exit(1);
}

const now = Date.now();
const DEMO_REGISTRY = {
  revision: "demo-ui-pack-1",
  folders: [{ id: "games", name: "Games" }, { id: "apps", name: "Apps" }],
  teams: [
    {
      id: "vibesquad", name: "VibeSquad", color: "#b07cf5",
      leadFlagTokens: 150000, leadAutoHandoffTokens: 250000, leadHardCapTokens: 300000,
      brainstormWarnTokens: 80000, brainstormRestartTokens: 150000,
      lanes: [
        { id: "riffbot", name: "RiffBot", hub: true, paths: ["VibeSquad"] },
        { id: "desk", name: "Desk", code: "@desk", paths: ["VibeSquad"] },
        { id: "art", name: "Art Direction", code: "@art", paths: ["VibeSquad"] },
        { id: "ui", name: "UI Polish", code: "@ui", paths: ["VibeSquad"] },
        { id: "release", name: "Release", code: "@rel", paths: ["VibeSquad"] },
      ],
      paths: ["VibeSquad"],
    },
    {
      id: "pixelforge", name: "PixelForge", folder: "games", color: "#4cc9f0",
      lanes: [
        { id: "riffbot", name: "RiffBot", hub: true, paths: ["PixelForge"] },
        { id: "combat", name: "Combat Loop", code: "@cbt", paths: ["PixelForge"] },
      ],
      paths: ["PixelForge"],
    },
  ],
};

const DEMO_WORK = [
  { workId: "w-cockpit-layout", project: "vibesquad", lane: "desk", state: "active", nextAction: "Build page layout and station strip", spend: { usd: 1.42 } },
  { workId: "w-art-icons", project: "vibesquad", lane: "art", state: "queued", nextAction: "Station icon contrast pass", spend: { usd: 0.65 } },
  { workId: "w-ui-cards", project: "vibesquad", lane: "ui", state: "evidence-ready", nextAction: "Verify card density at 1440px", spend: { usd: 0.88 } },
  { workId: "w-rel-gate", project: "vibesquad", lane: "release", state: "blocked", nextAction: "Approve beta release channel", spend: { usd: 0.31 } },
];

const DEMO_DECISIONS = [
  {
    id: "dec-layout-1", squad: "vibesquad", lane: "desk", kind: "yesno",
    ask: "Keep the chat panel docked on the right at 1/4 width by default?",
    decides: "Locks the default right-stack width across Shell v2 screens.",
    alts: ["Keep docked 1/4 width", "Start collapsed to a floating pill"],
    lean: "Keep docked 1/4 width", ts: now - 12 * 60_000,
  },
  {
    id: "dec-theme-2", squad: "vibesquad", lane: "art", kind: "answer",
    ask: "Which surface treatment for the station strip?",
    decides: "Sets the surface contrast across station tabs.",
    alts: ["Subtle chrome bevels + high-contrast text", "Flat monochrome tabs"],
    lean: "Subtle chrome bevels + high-contrast text", ts: now - 28 * 60_000,
  },
];

const DEMO_PROPOSAL = {
  laneId: "ui", authorizationState: "none",
  proposal: {
    id: "prop-demo-1", title: "Compact Timeline Feature Cards", status: "open", revision: 1,
    promise: { kind: "deliver", direction: "Group timeline rows by feature", spendingLimit: { maxUsd: 4.0 } },
  },
};

function installDemoRoutes(baseOrigin) {
  return async (context) => {
    await context.route("**/*", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== baseOrigin && !url.protocol.startsWith("data") && !url.protocol.startsWith("blob")) {
        return route.abort();
      }
      const p = url.pathname;
      if (p === "/api/teams" && req.method() === "GET") return route.fulfill({ json: DEMO_REGISTRY });
      if (p === "/__vibesquad/health") return route.fulfill({ json: { ok: true, lanEnabled: false, exposedIps: [], configWarnings: [] } });
      if (p === "/__vibesquad/scheduler/status") {
        return route.fulfill({
          json: {
            ok: true, work: DEMO_WORK,
            projects: { vibesquad: { waveNumber: 4, state: "active", running: true }, pixelforge: { waveNumber: 2, state: "active", running: true } },
          },
        });
      }
      if (p === "/__vibesquad/decisions") return route.fulfill({ json: { items: DEMO_DECISIONS } });
      if (p.startsWith("/__vibesquad/proposals/")) {
        return route.fulfill({ json: url.searchParams.has("pending") ? { ok: true, items: [DEMO_PROPOSAL] } : { ok: true, ...DEMO_PROPOSAL } });
      }
      if (p.startsWith("/__vibesquad/") || p.startsWith("/api/")) return route.fulfill({ json: { ok: true } });
      return route.continue();
    });
  };
}

async function snapshotStaticHtml(page) {
  return await page.evaluate(async () => {
    const imgs = [...document.querySelectorAll("img")];
    const cache = new Map();
    async function toDataUri(url) {
      if (!url || url.startsWith("data:") || url.startsWith("blob:")) return url;
      if (cache.has(url)) return cache.get(url);
      try {
        const res = await fetch(url);
        if (!res.ok) return url;
        const blob = await res.blob();
        const dataUri = await new Promise((resolve) => {
          const reader = new FileReader();
          reader.onloadend = () => resolve(String(reader.result || url));
          reader.readAsDataURL(blob);
        });
        cache.set(url, dataUri);
        return dataUri;
      } catch { return url; }
    }
    for (const img of imgs) {
      if (getComputedStyle(img).display === "none") { img.removeAttribute("srcset"); continue; }
      const src = img.currentSrc || img.getAttribute("src");
      if (src) { img.setAttribute("src", await toDataUri(src)); img.removeAttribute("srcset"); }
    }
    const usedCss = [];
    const seenKeyframes = new Set();
    function collectRules(ruleList) {
      const out = [];
      for (const rule of ruleList) {
        if (rule.type === CSSRule.STYLE_RULE) {
          const sel = rule.selectorText;
          let keep = false;
          for (const rawPart of sel.split(",")) {
            const p = rawPart.trim();
            if (!p) continue;
            try { if (document.querySelector(p)) { keep = true; break; } } catch { keep = true; break; }
          }
          if (!keep && /:(hover|focus|focus-visible|focus-within|active|checked|disabled|placeholder|before|after|scrollbar)/.test(sel)) {
            for (const rawPart of sel.split(",")) {
              const cleaned = rawPart.replace(/::?[a-zA-Z-]+(\([^)]*\))?/g, "").trim();
              if (cleaned) { try { if (document.querySelector(cleaned)) { keep = true; break; } } catch {} }
            }
          }
          if (keep) out.push(rule.cssText);
        } else if (rule.type === CSSRule.MEDIA_RULE && window.matchMedia(rule.conditionText).matches) {
          const inner = collectRules(rule.cssRules);
          if (inner.length) out.push(`@media ${rule.conditionText} {\n${inner.join("\n")}\n}`);
        } else if (rule.type === CSSRule.SUPPORTS_RULE) {
          const inner = collectRules(rule.cssRules);
          if (inner.length) out.push(`@supports ${rule.conditionText} {\n${inner.join("\n")}\n}`);
        } else if (rule.type === CSSRule.KEYFRAMES_RULE && !seenKeyframes.has(rule.name)) {
          seenKeyframes.add(rule.name);
          out.push(rule.cssText);
        }
      }
      return out;
    }
    for (const sheet of [...document.styleSheets]) {
      try { usedCss.push(...collectRules(sheet.cssRules)); } catch {}
    }
    let cssText = usedCss.join("\n");
    const urlMatches = [...new Set([...cssText.matchAll(/url\(["']?([^"')]+)["']?\)/g)].map(m => m[1]))];
    for (const rawUrl of urlMatches) {
      if (rawUrl.startsWith("data:") || /\.(woff2?|ttf|otf|eot)(\?|$)/i.test(rawUrl)) continue;
      cssText = cssText.split(rawUrl).join(await toDataUri(new URL(rawUrl, location.href).href));
    }
    const clone = document.documentElement.cloneNode(true);
    for (const el of clone.querySelectorAll("script, link[rel='stylesheet'], link[rel='modulepreload'], style")) el.remove();
    const head = clone.querySelector("head") || clone.insertBefore(document.createElement("head"), clone.firstChild);
    const meta = document.createElement("meta");
    meta.setAttribute("charset", "utf-8");
    head.prepend(meta);
    const styleEl = document.createElement("style");
    styleEl.textContent = cssText;
    head.appendChild(styleEl);
    return "<!doctype html>\n" + clone.outerHTML;
  });
}

const clickStation = (id) => async (page) => {
  const btn = page.locator(`#station-tab-${id}`);
  if (!(await btn.isVisible().catch(() => false))) {
    const more = page.locator("summary.shell-v2-station-more-summary");
    if (await more.count()) await more.click();
  }
  await btn.click();
  await page.waitForTimeout(400);
};

const ALL_TARGETS = [
  { name: "home", label: "Home", path: "/?demo=1&riff=1", waitFor: '[data-testid="boring-app"]' },
  { name: "project", label: "Project", path: "/?demo=1&riff=1&team=vibesquad&focus=1", waitFor: '[data-testid="shell-v2-build-overview"]' },
  { name: "decisions", label: "Decisions", path: "/?demo=1&riff=1&view=decisions", waitFor: '[data-testid="boring-app"]' },
  { name: "lane", label: "Lane", path: "/?demo=1&riff=1&team=vibesquad&lane=ui-bois", waitFor: '[data-testid="boring-app"]' },
  { name: "chat", label: "Chat", path: "/?demo=1&riff=1&team=vibesquad&agent=demo-lead-ui-bois", waitFor: '[data-testid="boring-app"]' },
  { name: "timeline", label: "Timeline", path: "/?demo=1&riff=1&team=vibesquad&focus=1", waitFor: '[data-testid="shell-v2-build-overview"]', afterLoad: clickStation("timeline") },
  { name: "usage", label: "Usage", path: "/?demo=1&riff=1&team=vibesquad&focus=1", waitFor: '[data-testid="shell-v2-build-overview"]', afterLoad: clickStation("usage") },
  { name: "conference", label: "Conference", path: "/?demo=1&riff=1&team=vibesquad&focus=1", waitFor: '[data-testid="shell-v2-build-overview"]', afterLoad: clickStation("conference") },
  { name: "storybook", label: "Storybook", path: "/?demo=1&riff=1&team=vibesquad&focus=1", waitFor: '[data-testid="shell-v2-build-overview"]', afterLoad: clickStation("storybook") },
  { name: "blueprint", label: "Blueprint", path: "/?demo=1&riff=1&team=vibesquad&focus=1", waitFor: '[data-testid="shell-v2-build-overview"]', afterLoad: clickStation("blueprint") },
  { name: "darkroom", label: "Darkroom", path: "/?demo=1&riff=1&team=vibesquad&focus=1", waitFor: '[data-testid="shell-v2-build-overview"]', afterLoad: clickStation("darkroom") },
  { name: "gallery", label: "Gallery", path: "/?demo=1&riff=1&team=vibesquad&focus=1", waitFor: '[data-testid="shell-v2-build-overview"]', afterLoad: clickStation("gallery") },
  { name: "wireframe", label: "Wireframe", path: "/?demo=1&riff=1&team=vibesquad&focus=1", waitFor: '[data-testid="shell-v2-build-overview"]', afterLoad: clickStation("wireframe") },
  { name: "release", label: "Release", path: "/?demo=1&riff=1&team=vibesquad&focus=1", waitFor: '[data-testid="shell-v2-build-overview"]', afterLoad: clickStation("release") },
  { name: "inbox", label: "Inbox", path: "/?demo=1&riff=1&team=vibesquad&focus=1", waitFor: '[data-testid="shell-v2-build-overview"]', afterLoad: clickStation("inbox") },
  { name: "squad", label: "Squad", path: "/?demo=1&riff=1&team=vibesquad&focus=1", waitFor: '[data-testid="shell-v2-build-overview"]', afterLoad: clickStation("squad") },
  { name: "dials", label: "Dials", path: "/?demo=1&riff=1&team=vibesquad&focus=1", waitFor: '[data-testid="shell-v2-build-overview"]', afterLoad: clickStation("dials") },
  { name: "sound", label: "Sound", path: "/?demo=1&riff=1&team=vibesquad&focus=1", waitFor: '[data-testid="shell-v2-build-overview"]', afterLoad: clickStation("sound") },
  { name: "playtest", label: "Playtest", path: "/?demo=1&riff=1&team=vibesquad&focus=1", waitFor: '[data-testid="shell-v2-build-overview"]', afterLoad: clickStation("playtest") },
  { name: "phone", label: "Phone", path: "/?demo=1&riff=1&team=vibesquad&focus=1", waitFor: '[data-testid="shell-v2-build-overview"]', afterLoad: clickStation("phone") },
];

const targets = ONLY_FIRST_THREE
  ? ALL_TARGETS.slice(0, 3)
  : ONLY_NAMES.length
    ? ALL_TARGETS.filter(t => ONLY_NAMES.includes(t.name))
    : ALL_TARGETS;

const manifestPath = path.join(OUT_DIR, "manifest.json");
const existing = new Map();
if ((ONLY_FIRST_THREE || ONLY_NAMES.length) && fs.existsSync(manifestPath)) {
  try {
    const prev = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    for (const s of prev?.screens || []) if (s?.id) existing.set(s.id, s);
  } catch {}
}

await withBrowserSession({ chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
  const routes = installDemoRoutes(new URL(baseUrl).origin);
  for (const theme of ["dark", "light"]) {
    for (const target of targets) {
      const slug = `${target.name}-${theme}`;
      const { context, page } = await openPage({
        label: slug,
        url: `${baseUrl}${target.path}`,
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: theme },
        initScript: `
          localStorage.setItem("vs.vibePicked", "1");
          localStorage.setItem("vs.shell", "v2");
          localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "${theme}" }));
        `,
        routes,
      });

      await page.locator(`html[data-theme="${theme}"]`).waitFor({ timeout: 10000 });
      await page.locator(target.waitFor).first().waitFor({ timeout: 10000 });
      await page.waitForTimeout(300);
      if (target.afterLoad) {
        await target.afterLoad(page);
        await page.waitForTimeout(250);
      }

      const pngFile = `${slug}.png`;
      const htmlFile = `${slug}.html`;
      const regions = await page.evaluate(() => {
        const specs = [
          { id: "rail", title: "Nav rail", kind: "nav", sel: 'aside.boring-rail, nav.boring-rail, [data-testid="shell-v2-project-rail"], .boring-rail' },
          { id: "topbar", title: "Top bar", kind: "topbar", sel: '[data-testid="boring-topbar"], header.boring-topbar, [data-testid="shell-v2-transport-bar"]' },
          { id: "tabs", title: "Station tabs", kind: "tabs", sel: '[data-testid="shell-v2-station-strip"], .shell-v2-station-bar' },
          { id: "main", title: "Main", kind: "stage", sel: '[data-testid="shell-v2-station-panel"], [data-testid="shell-v2-build-overview"], main.boring-main, .shell-v2-center, main' },
          { id: "chat", title: "Chat", kind: "chat", sel: '[data-testid="shell-v2-right-stack"], #shell-v2-overlord-chat' },
        ];
        const vw = window.innerWidth || 1440;
        const vh = window.innerHeight || 900;
        const out = [];
        for (const spec of specs) {
          const el = [...document.querySelectorAll(spec.sel)].find((node) => {
            const st = getComputedStyle(node);
            if (st.display === "none" || st.visibility === "hidden") return false;
            const r = node.getBoundingClientRect();
            return r.width >= 20 && r.height >= 20;
          });
          if (!el) continue;
          const r = el.getBoundingClientRect();
          const x = Math.max(0, Math.round(r.left));
          const y = Math.max(0, Math.round(r.top));
          const x2 = Math.min(vw, Math.round(r.right));
          const y2 = Math.min(vh, Math.round(r.bottom));
          if (x2 - x >= 20 && y2 - y >= 20) {
            out.push({ id: spec.id, title: spec.title, kind: spec.kind, x, y, w: x2 - x, h: y2 - y });
          }
        }
        return out;
      });
      await page.screenshot({ path: path.join(OUT_DIR, pngFile), fullPage: false });
      fs.writeFileSync(path.join(OUT_DIR, htmlFile), await snapshotStaticHtml(page), "utf8");
      existing.set(slug, {
        id: slug,
        screenId: target.name,
        name: target.label,
        theme,
        capturedAt: new Date().toISOString(),
        htmlFile,
        pngFile,
        viewport: { width: 1440, height: 900 },
        regions,
      });
      console.log(`Captured ${slug}`);
      await context.close();
    }
  }
});

fs.writeFileSync(
  manifestPath,
  JSON.stringify({ version: 1, project: PROJECT, screens: [...existing.values()] }, null, 2) + "\n",
  "utf8",
);
console.log(`Wrote manifest: ${manifestPath} (${existing.size} screens)`);
