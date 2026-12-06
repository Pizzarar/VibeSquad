// E1 (bug-1206e): summarize a typing-trace.mjs run dir. Usage: node scripts/perf/analyze.mjs <runDir> [distDir]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { SourceMapConsumer } = require("source-map-js");
const dir = process.argv[2];
const dist = process.argv[3] || path.join(os.homedir(), ".cache", "bug-1206e-work", "dist");
const d = JSON.parse(fs.readFileSync(path.join(dir, "perf.json"), "utf8"));
const q = (xs, p) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const r1 = (n) => Math.round(n * 10) / 10;
const mapCache = new Map();
function orig(url, line, col) {
  const f = (url || "").split("/").pop().replace(/\?.*/, "");
  if (!f.endsWith(".js")) return `${f || "(native)"}`;
  const mp = path.join(dist, "assets", f + ".map");
  if (!fs.existsSync(mp)) return `${f}:${line + 1}`;
  if (!mapCache.has(mp)) mapCache.set(mp, new SourceMapConsumer(JSON.parse(fs.readFileSync(mp, "utf8"))));
  const o = mapCache.get(mp).originalPositionFor({ line: line + 1, column: Math.max(0, col) });
  return o.source ? `${o.source.replace(/^(\.\.\/)+/, "")}:${o.line}` : `${f}:${line + 1}`;
}
const res = { phases: {} };
for (const phase of ["idle", "typing"]) {
  const t0 = d.t0[phase], t1 = d.t0[phase + "_end"], secs = (t1 - t0) / 1000;
  const inP = (x) => { const a = x.start ?? x.at; return a >= t0 && a <= t1; }; // by time window: buffered observers deliver late, so the phase tag is unreliable
  const lt = d.longtasks.filter(inP), loaf = d.loaf.filter(inP), keys = d.keys.filter(inP), ev = d.evt.filter(inP);
  const sse = d.sse.filter(inP), fe = d.fetches.filter(inP), cm = d.commits.filter(inP);
  const o = { secs: r1(secs) };
  o.longtask = { n: lt.length, max: r1(Math.max(0, ...lt.map((x) => x.dur))), total: r1(lt.reduce((a, x) => a + x.dur, 0)), over200: lt.filter((x) => x.dur > 200).length, over100: lt.filter((x) => x.dur > 100).length };
  o.keyToPaint = { n: keys.length, p50: r1(q(keys.map((k) => k.ms), 0.5)), p95: r1(q(keys.map((k) => k.ms), 0.95)), max: r1(Math.max(0, ...keys.map((k) => k.ms))) };
  const kd = ev.filter((e) => e.name === "keydown" || e.name === "keypress" || e.name === "input" || e.name === "keyup");
  o.eventTiming = { slowEvents: kd.length, max: r1(Math.max(0, ...kd.map((e) => e.dur))), p95: r1(q(kd.map((e) => e.dur), 0.95)) };
  o.sse = { msgs: sse.length, perSec: r1(sse.length / secs), bytes: sse.reduce((a, x) => a + x.bytes, 0), maxBytes: Math.max(0, ...sse.map((x) => x.bytes)), byKind: Object.fromEntries(Object.entries(sse.reduce((m, x) => ((m[x.kind] = (m[x.kind] || 0) + 1), m), {})).sort((a, b) => b[1] - a[1]).slice(0, 8)) };
  const fb = {}; for (const f of fe) { const e = (fb[f.url] ||= { n: 0, bytes: 0, ms: 0 }); e.n++; e.bytes += f.bytes; e.ms += f.ms; }
  o.fetch = { n: fe.length, perSec: r1(fe.length / secs), bytes: fe.reduce((a, x) => a + x.bytes, 0), maxBytes: Math.max(0, ...fe.map((x) => x.bytes)), top: Object.entries(fb).sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 6).map(([u, v]) => ({ url: u, n: v.n, bytes: v.bytes, avgMs: r1(v.ms / v.n) })) };
  o.commits = { n: cm.length, perSec: r1(cm.length / secs), totalMs: r1(cm.reduce((a, x) => a + x.dur, 0)), maxMs: r1(Math.max(0, ...cm.map((x) => x.dur))), p95Ms: r1(q(cm.map((x) => x.dur), 0.95)), medianComponents: q(cm.map((x) => x.n), 0.5) };
  const comp = {}; for (const c of cm) for (const [n, v] of Object.entries(c.rendered)) { const e = (comp[n] ||= { n: 0, self: 0 }); e.n += v.n; e.self += v.self; }
  o.topByCount = Object.entries(comp).sort((a, b) => b[1].n - a[1].n).slice(0, 15).map(([k, v]) => ({ k, n: v.n, selfMs: r1(v.self) }));
  o.topBySelf = Object.entries(comp).sort((a, b) => b[1].self - a[1].self).slice(0, 15).map(([k, v]) => ({ k, n: v.n, selfMs: r1(v.self) }));
  // commits within 120ms after a keydown = keystroke-driven (rest = push-driven)
  if (phase === "typing") {
    const ks = d.keys.filter(inP).map((k) => k.at); const kc = {};
    let nk = 0, nother = 0;
    for (const c of cm) { if (ks.some((k) => c.at >= k && c.at - k < 120)) { nk++; for (const [n, v] of Object.entries(c.rendered)) { const e = (kc[n] ||= { n: 0, self: 0 }); e.n += v.n; e.self += v.self; } } else nother++; }
    o.keyCommits = { keyDriven: nk, other: nother, perKey: r1(nk / Math.max(1, ks.length)), top: Object.entries(kc).sort((a, b) => b[1].self - a[1].self).slice(0, 12).map(([k, v]) => ({ k, n: v.n, selfMs: r1(v.self), perKeyN: r1(v.n / Math.max(1, ks.length)) })) };
  }
  // LoAF script attribution
  const bySrc = {};
  for (const l of loaf) for (const s of l.scripts) { const k = `${s.type}:${s.inv || ""}:${s.fn || ""}@${orig(s.src, 0, 0)}`; const e = (bySrc[k] ||= { n: 0, ms: 0, max: 0 }); e.n++; e.ms += s.dur; e.max = Math.max(e.max, s.dur); }
  o.loaf = { n: loaf.length, max: r1(Math.max(0, ...loaf.map((x) => x.dur))), total: r1(loaf.reduce((a, x) => a + x.dur, 0)), renderTotal: r1(loaf.reduce((a, x) => a + x.render, 0)), topScripts: Object.entries(bySrc).sort((a, b) => b[1].ms - a[1].ms).slice(0, 8).map(([k, v]) => ({ k, n: v.n, ms: r1(v.ms), max: r1(v.max) })) };
  // CPU profile: self time by original source location, and by function
  const prof = JSON.parse(fs.readFileSync(path.join(dir, `cpu-${phase}.cpuprofile`), "utf8"));
  const byId = new Map(prof.nodes.map((n) => [n.id, n]));
  const self = new Map(); let total = 0, idle = 0;
  prof.samples.forEach((id, i) => { const dt = (prof.timeDeltas[i] || 0) / 1000; const n = byId.get(id); const fn = n.callFrame.functionName; total += dt; if (fn === "(idle)") { idle += dt; return; } const key = fn + "|" + n.callFrame.url + "|" + n.callFrame.lineNumber + "|" + n.callFrame.columnNumber; self.set(key, (self.get(key) || 0) + dt); });
  o.cpu = { totalMs: r1(total), idleMs: r1(idle), busyMs: r1(total - idle), busyPct: r1(((total - idle) / total) * 100), top: [...self].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, ms]) => { const [fn, url, ln, col] = k.split("|"); return { fn: fn || "(anon)", ms: r1(ms), loc: orig(url, Number(ln), Number(col)) }; }) };
  // inclusive time per function (tree roll-up) for first-party frames
  const parent = new Map(); for (const n of prof.nodes) for (const c of n.children || []) parent.set(c, n.id);
  const incl = new Map();
  prof.samples.forEach((id, i) => { const dt = (prof.timeDeltas[i] || 0) / 1000; const seen = new Set(); for (let x = id; x; x = parent.get(x)) { const n = byId.get(x); const key = n.callFrame.functionName + "|" + n.callFrame.url + "|" + n.callFrame.lineNumber + "|" + n.callFrame.columnNumber; if (seen.has(key)) continue; seen.add(key); incl.set(key, (incl.get(key) || 0) + dt); } });
  o.cpu.inclusive = [...incl].filter(([k]) => /\/assets\/index-/.test(k) && !k.startsWith("|")).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, ms]) => { const [fn, url, ln, col] = k.split("|"); return { fn, ms: r1(ms), loc: orig(url, Number(ln), Number(col)) }; });
  res.phases[phase] = o;
}
res.env = d.env;
fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify(res, null, 1));
console.log(JSON.stringify(res, null, 1));
