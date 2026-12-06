// E1 (bug-1206e): headless Chromium against the live server (through scripts/perf/proxy.mjs serving the profiling build).
// Phases: idle (no input, WS/SSE-driven renders only) then typing in the chat composer. Never presses Enter: nothing is sent.
// Usage: node scripts/perf/typing-trace.mjs <outDir> [seconds=30] [agentLabel=Bugs]
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { resolvePlaywright, findBrowser } from "../ui-overlap/env.mjs";
import { requestLocalLoginUrl } from "../../server/local-token.mjs";

const out = process.argv[2];
const SECS = Number(process.argv[3] || 30);
const AGENT = process.argv[4] || "Bugs";
const BASE = process.env.PERF_BASE || "http://127.0.0.1:5291";
fs.mkdirSync(out, { recursive: true });
const pw = resolvePlaywright();
const chromium = pw.chromium ?? pw.default?.chromium ?? pw;

const INIT = `(() => {
  const P = (window.__perf = { phase: "boot", commits: [], longtasks: [], loaf: [], sse: [], fetches: [], keys: [], evt: [], comp: {} });
  const t = () => performance.now();
  // React DevTools hook: per-commit component render counts + self time (react-dom/profiling build).
  const names = new WeakMap();
  const nameOf = (f) => { const ty = f.type; if (!ty) return null; if (typeof ty === "function") return ty.displayName || ty.name || "anon"; if (ty.displayName) return ty.displayName; const inner = ty.type || ty.render; if (inner) return (inner.displayName || inner.name || "anon") + (ty.$$typeof && String(ty.$$typeof.description||"").includes("memo") ? "(memo)" : ""); return null; };
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true, renderers: new Map(), isDisabled: false,
    inject(r) { const id = this.renderers.size + 1; this.renderers.set(id, r); return id; },
    onScheduleFiberRoot() {}, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {},
    checkDCE() {},
    onCommitFiberRoot(id, root) {
      const c0 = t(); const phase = P.phase; const rendered = {}; let n = 0;
      const walk = (f) => {
        for (; f; f = f.sibling) {
          if (!((f.flags | f.subtreeFlags) & 1)) continue;
          if ((f.flags & 1) && f.alternate && (f.tag === 0 || f.tag === 1 || f.tag === 11 || f.tag === 14 || f.tag === 15)) {
            const nm = nameOf(f); if (nm) { let ch = 0; for (let c = f.child; c; c = c.sibling) ch += c.actualDuration || 0; const self = Math.max(0, (f.actualDuration || 0) - ch); const e = (rendered[nm] ||= { n: 0, self: 0 }); e.n++; e.self += self; n++; }
          }
          if (f.child) walk(f.child);
        }
      };
      try { walk(root.current); } catch (e) {}
      const dur = root.current.actualDuration || 0;
      P.commits.push({ at: c0, phase, dur, n, rendered });
      for (const [k, v] of Object.entries(rendered)) { const e = (P.comp[phase] ||= {})[k] ||= { n: 0, self: 0 }; e.n += v.n; e.self += v.self; }
    },
  };
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) P.longtasks.push({ phase: P.phase, start: e.startTime, dur: e.duration }); }).observe({ type: "longtask", buffered: true }); } catch (e) {}
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) P.loaf.push({ phase: P.phase, start: e.startTime, dur: e.duration, block: e.blockingDuration, render: e.renderStart ? e.startTime + e.duration - e.renderStart : 0, scripts: e.scripts.map((s) => ({ src: s.sourceURL, fn: s.sourceFunctionName, pos: s.sourceCharPosition, inv: s.invoker, type: s.invokerType, dur: s.duration })) }); }).observe({ type: "long-animation-frame", buffered: true }); } catch (e) {}
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) P.evt.push({ phase: P.phase, name: e.name, start: e.startTime, dur: e.duration, proc: e.processingEnd - e.processingStart, delay: e.processingStart - e.startTime }); }).observe({ type: "event", durationThreshold: 16, buffered: true }); } catch (e) {}
  // SSE message rate/size
  const ES = window.EventSource;
  window.EventSource = function (u, o) { const es = new ES(u, o); es.addEventListener("message", (m) => { let k = ""; try { k = JSON.parse(m.data).kind || ""; } catch (e) {} P.sse.push({ phase: P.phase, at: t(), bytes: (m.data || "").length, kind: k }); }); return es; };
  window.EventSource.prototype = ES.prototype; Object.assign(window.EventSource, ES);
  // fetch rate/size
  const F = window.fetch;
  window.fetch = async function (...a) { const u = String(a[0] && a[0].url || a[0]); const s = t(); const r = await F.apply(this, a); try { const cl = Number(r.headers.get("content-length")) || 0; P.fetches.push({ phase: P.phase, at: s, ms: t() - s, bytes: cl, url: u.replace(/[?#].*/, "").slice(0, 80) }); r.clone().text().then((x) => { const e = P.fetches[P.fetches.length - 1]; if (e && !e.bytes) e.bytes = x.length; }).catch(() => {}); } catch (e) {} return r; };
  // keystroke -> paint (keydown to the frame after the input handler ran)
  addEventListener("keydown", (e) => { const s = t(); requestAnimationFrame(() => { const mc = new MessageChannel(); mc.port1.onmessage = () => P.keys.push({ phase: P.phase, at: s, ms: t() - s }); mc.port2.postMessage(0); }); }, true);
})();`;

// One-time login nonce from the live server through the shared helper (the token header is minted only in server/local-token.mjs).
const loginUrl = new URL(await requestLocalLoginUrl());
const loginPath = loginUrl.pathname + loginUrl.search;

const browser = await chromium.launch({ executablePath: findBrowser(), headless: true, args: ["--no-sandbox"] });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
const page = await ctx.newPage();
await page.addInitScript(INIT);
await page.goto(BASE + loginPath, { waitUntil: "load" });
await page.goto(BASE + "/?perf=1", { waitUntil: "load" });
await page.waitForTimeout(6000);
await page.getByRole("button", { name: "Continue" }).click({ timeout: 2000 }).catch(() => {});
await page.getByText(AGENT, { exact: true }).first().click();
const ta = page.locator("textarea").first();
await ta.waitFor({ timeout: 15000 });
await page.waitForTimeout(8000); // settle initial hydrate/timeline loads
const cdp = await ctx.newCDPSession(page);
await cdp.send("Profiler.enable");
await cdp.send("Profiler.setSamplingInterval", { interval: 200 });

async function phase(name, fn) {
  await page.evaluate((n) => { window.__perf.phase = n; window.__perf.t0 ||= {}; window.__perf.t0[n] = performance.now(); }, name);
  await cdp.send("Profiler.start");
  await fn();
  const { profile } = await cdp.send("Profiler.stop");
  await page.evaluate((n) => { window.__perf.t0[n + "_end"] = performance.now(); }, name);
  fs.writeFileSync(path.join(out, `cpu-${name}.cpuprofile`), JSON.stringify(profile));
}
await phase("idle", () => page.waitForTimeout(SECS * 1000));
await ta.click();
await phase("typing", async () => {
  const text = "the quick brown fox jumps over the lazy dog while many agents stream output ";
  const end = Date.now() + SECS * 1000; let i = 0;
  while (Date.now() < end) { await page.keyboard.type(text[i++ % text.length], { delay: 0 }); await page.waitForTimeout(90); }
});
await ta.fill("");
const data = await page.evaluate(() => window.__perf);
data.env = await page.evaluate(() => ({ ua: navigator.userAgent, agentsInDom: document.querySelectorAll("[data-agent-id]").length, nodes: document.getElementsByTagName("*").length }));
fs.writeFileSync(path.join(out, "perf.json"), JSON.stringify(data));
await page.screenshot({ path: path.join(out, "end.png") });
await browser.close();
console.log("done", out, "commits", data.commits.length, "longtasks", data.longtasks.length, "keys", data.keys.length);
