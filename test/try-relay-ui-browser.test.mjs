import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build as viteBuild } from "vite";
import { browserSkipReason, findBrowser, newestMtime, resolvePlaywright } from "../scripts/ui-overlap/env.mjs";
import { createRelayServer } from "../server/relay-server.mjs";
import { createInProcessDispatcher, createRelayHost, loadOrCreateHostKeypair, selfCertifyingHostId } from "../server/relay-tunnel.mjs";
import { createTryFrameStore, isTryFrameAssetPath, TRY_FRAME_PREFIX } from "../server/try-frame.mjs";
import { discoverGodotEngines, findWebTemplates, pickGodotEngine } from "../server/try-godot.mjs";
import { TRY_RELAY_UNAVAILABLE_MESSAGE } from "../src/shellV2TryMonitorLogic.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHOTS_DIR = process.env.VS_TEST_TRY_RELAY_SHOTS_DIR || "";
const SAVE_SHOTS = Boolean(SHOTS_DIR);

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const browserSkip = browserSkipReason({ pw, exe });

const tmpRoot = mkdtempSync(join(process.env.VS_TEST_TMPDIR || process.env.TMPDIR || "/tmp", "vs-try-relay-ui-"));
after(() => rmSync(tmpRoot, { recursive: true, force: true }));

function findGodot47() {
  try {
    const engines = discoverGodotEngines();
    const engine = pickGodotEngine("4.7", engines);
    const templates = findWebTemplates(engine.templateVersion);
    return { engine, templates };
  } catch (err) {
    return { skip: err?.message || "Godot 4.7 or web templates missing" };
  }
}

function createViteDemoDist(dir) {
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/assets/style.css"></head><body><main id="app"></main><script type="module" src="/assets/main.js"></script></body></html>`,
  );
  writeFileSync(
    join(dir, "assets", "style.css"),
    `body{margin:0;background:#102030;color:#f4f7fb;font-family:system-ui;display:grid;place-items:center;min-height:100vh}.card{padding:24px;border-radius:12px;background:#1c3148;text-align:center}button{min-height:44px;padding:0 20px;border-radius:8px;border:0;background:#38c98a;color:#08121a;font:600 16px system-ui}`,
  );
  writeFileSync(
    join(dir, "assets", "store.js"),
    `export function readCount(){try{return Number(localStorage.getItem("demo_count")||"0")||0}catch{return 0}}export function writeCount(n){try{localStorage.setItem("demo_count",String(n))}catch{}}`,
  );
  writeFileSync(
    join(dir, "assets", "main.js"),
    `import { readCount, writeCount } from "./store.js";let n=readCount();const app=document.getElementById("app");app.innerHTML='<div class="card"><h1>Demo App</h1><p id="cnt">Count: '+n+'</p><button id="tap" type="button">Tap me</button></div>';const el=document.getElementById("cnt");document.getElementById("tap").addEventListener("click",()=>{n+=1;writeCount(n);el.textContent="Count: "+n;window.__viteCount=n});window.__viteReady=true;window.__viteCount=n;console.log("VSVITE_READY count="+n);`,
  );
}

function createAndExportGodotDemo(dir) {
  const projDir = join(dir, "proj");
  const distDir = join(dir, "dist");
  mkdirSync(distDir, { recursive: true });
  mkdirSync(projDir, { recursive: true });
  const info = findGodot47();
  if (info.skip) return { skip: info.skip };

  writeFileSync(
    join(projDir, "project.godot"),
    `config_version=5\n[application]\nconfig/name="TryRelayDemo"\nrun/main_scene="res://main.tscn"\nconfig/features=PackedStringArray("4.7", "GL Compatibility")\n[display]\nwindow/size/viewport_width=390\nwindow/size/viewport_height=600\nwindow/stretch/mode="canvas_items"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\nrenderer/rendering_method.mobile="gl_compatibility"\n`,
  );
  writeFileSync(
    join(projDir, "main.tscn"),
    `[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1_main"]\n[node name="Main" type="Node2D"]\nscript = ExtResource("1_main")\n`,
  );
  writeFileSync(
    join(projDir, "main.gd"),
    `extends Node2D
const SAVE_PATH := "user://relay_demo_save.json"
var x_pos: float = 40.0
var speed: float = 120.0
var tap_count: int = 0
var frame_count: int = 0
var box_color: Color = Color(0.20, 0.85, 0.55)
var audio_player: AudioStreamPlayer
var label: Label
var sound_played: bool = false
func _ready() -> void:
\t_load_save()
\tlabel = Label.new()
\tlabel.position = Vector2(16, 16)
\tlabel.add_theme_font_size_override("font_size", 22)
\tadd_child(label)
\taudio_player = AudioStreamPlayer.new()
\tvar wav := AudioStreamWAV.new()
\twav.format = AudioStreamWAV.FORMAT_16_BITS
\twav.mix_rate = 22050
\tvar samples := 2205
\tvar data := PackedByteArray()
\tdata.resize(samples * 2)
\tfor i in samples:
\t\tvar t := float(i) / 22050.0
\t\tdata.encode_s16(i * 2, int(sin(t * TAU * 440.0) * 16000.0 * (1.0 - float(i) / float(samples))))
\twav.data = data
\taudio_player.stream = wav
\tadd_child(audio_player)
\t_update_label()
\tvar js_eval_res = JavaScriptBridge.eval("6 * 7")
\tprint("VSDEMO_EVAL=%s" % str(js_eval_res))
\tprint("VSDEMO_READY taps=%d" % tap_count)
func _load_save() -> void:
\tif FileAccess.file_exists(SAVE_PATH):
\t\tvar f := FileAccess.open(SAVE_PATH, FileAccess.READ)
\t\tif f:
\t\t\tvar parsed = JSON.parse_string(f.get_as_text())
\t\t\tf.close()
\t\t\tif typeof(parsed) == TYPE_DICTIONARY and parsed.has("taps"):
\t\t\t\ttap_count = int(parsed["taps"])
func _write_save() -> void:
\tvar f := FileAccess.open(SAVE_PATH, FileAccess.WRITE)
\tif f:
\t\tf.store_string(JSON.stringify({"taps": tap_count}))
\t\tf.flush()
\t\tf.close()
func _trigger() -> void:
\ttap_count += 1
\tspeed = -speed
\tbox_color = Color(0.95, 0.55, 0.20) if (tap_count % 2 == 1) else Color(0.20, 0.85, 0.55)
\t_write_save()
\taudio_player.play()
\tsound_played = true
\t_update_label()
\tprint("VSDEMO_TAP taps=%d sound=%s" % [tap_count, "yes" if sound_played else "no"])
func _update_label() -> void:
\tlabel.text = "Taps: %d\\nFrames: %d\\nSound: %s" % [tap_count, frame_count, "yes" if sound_played else "no"]
func _input(event: InputEvent) -> void:
\tif (event is InputEventMouseButton and event.pressed) or (event is InputEventScreenTouch and event.pressed) or (event is InputEventKey and event.pressed and not event.echo):
\t\t_trigger()
func _process(delta: float) -> void:
\tframe_count += 1
\tx_pos += speed * delta
\tif x_pos > 310.0:
\t\tx_pos = 310.0
\t\tspeed = -abs(speed)
\telif x_pos < 20.0:
\t\tx_pos = 20.0
\t\tspeed = abs(speed)
\tqueue_redraw()
\tif frame_count % 20 == 0:
\t\t_update_label()
\t\tprint("VSDEMO_FRAME frames=%d x=%d" % [frame_count, int(x_pos)])
func _draw() -> void:
\tdraw_rect(Rect2(0, 0, 390, 600), Color(0.10, 0.14, 0.22))
\tdraw_rect(Rect2(x_pos, 220, 60, 60), box_color)
\tdraw_circle(Vector2(x_pos + 30, 340), 22, Color(0.95, 0.85, 0.30))
`,
  );
  writeFileSync(
    join(projDir, "export_presets.cfg"),
    `[preset.0]\nname="Web"\nplatform="Web"\nrunnable=true\nexport_filter="all_resources"\nexport_path="${distDir}/index.html"\n[preset.0.options]\ncustom_template/release="${info.templates.release}"\nvariant/extensions_support=false\nvariant/thread_support=false\nhtml/canvas_resize_policy=2\nhtml/focus_canvas_on_start=true\n`,
  );
  execFileSync(info.engine.path, ["--headless", "--path", projDir, "--export-release", "Web", join(distDir, "index.html")], {
    stdio: "pipe",
    timeout: 90_000,
  });
  return { distDir };
}

async function buildRelayHarness(staticDir) {
  const harnessDir = join(tmpRoot, "harness");
  mkdirSync(harnessDir, { recursive: true });
  writeFileSync(
    join(harnessDir, "index.html"),
    `<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;height:100vh;background:var(--bg);color:var(--text);font-family:system-ui"><div id="root" style="height:100vh"></div><script type="module" src="./main.tsx"></script></body></html>`,
  );
  writeFileSync(
    join(harnessDir, "main.tsx"),
    `import React, { useCallback, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { connectRelay } from "${ROOT}/src/remoteRelayTransport.ts";
import { installRelayFetchShim } from "${ROOT}/src/relayFetchShim.ts";
import { TrySandboxedFrame, useTryFrameHref, useTrySaveVault } from "${ROOT}/src/TryFrameStage.tsx";

const themeVars = \`
html[data-theme="dark"]{--bg:#0d1117;--panel:#161b22;--well:#212836;--line:#334155;--text:#f0f4f8;--text-2:#cbd5e1;--mint:#38c98a;--cyan:#54c1e8}
html[data-theme="light"]{--bg:#f4f6f9;--panel:#ffffff;--well:#e2e8f0;--line:#cbd5e1;--text:#0f172a;--text-2:#334155;--mint:#15803d;--cyan:#0284c7}
html,body,#root{margin:0;height:100%;background:var(--bg);color:var(--text)}
.shell{display:flex;flex-direction:column;height:100%}
.bar{display:flex;align-items:center;gap:8px;padding:6px 8px;background:var(--panel);border-bottom:1px solid var(--line);flex:none}
.bar button{min-height:44px;padding:0 12px;border-radius:8px;border:1px solid var(--line);background:var(--well);color:var(--text);font:600 14px system-ui}
.stage{flex:1 1 0;min-height:0;position:relative}
\`;
const st = document.createElement("style");
st.textContent = themeVars;
document.head.appendChild(st);

class FunnelWS extends WebSocket {
  constructor(url: string) {
    const u = new URL(url);
    super("ws://" + location.host + u.pathname + u.search);
  }
}

let shimPromise: Promise<void> | null = null;
function ensureRelay(cfg: { endpoint: string; hostId: string; hostPubKey: string; token: string }) {
  if (!shimPromise) {
    shimPromise = (async () => {
      const client = await connectRelay({ endpoint: cfg.endpoint, hostId: cfg.hostId, hostPubKey: cfg.hostPubKey, WebSocketImpl: FunnelWS });
      await client.authenticate(cfg.token);
      installRelayFetchShim({
        client,
        reconnect: async () => {
          const c = await connectRelay({ endpoint: cfg.endpoint, hostId: cfg.hostId, hostPubKey: cfg.hostPubKey, WebSocketImpl: FunnelWS });
          await c.authenticate(cfg.token);
          return c;
        },
      });
    })();
  }
  return shimPromise;
}

function Harness() {
  const [state, setState] = useState<{ project: string; versionId: string; label: string; visit: number } | null>(null);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const getMainWindow = useCallback(() => frameRef.current?.contentWindow, []);
  useTrySaveVault({ projectId: state?.project ?? null, getMainWindow });
  const build = state ? { versionId: state.versionId, label: state.label, href: "http://127.0.0.1:4199/" } : null;
  const target = useTryFrameHref(state?.project ?? "", build, Boolean(state), state?.visit ?? 0);

  (window as any).__ui = {
    async connect(cfg: any) { await ensureRelay(cfg); },
    open(project: string, versionId: string, label: string, visit = 0) {
      setState({ project, versionId, label, visit });
    },
    close() { setState(null); },
    setTheme(theme: "dark" | "light") { document.documentElement.dataset.theme = theme; },
    getTarget: () => ({ href: target.href, pending: target.pending, relay: target.relay, expiresAt: target.expiresAt }),
  };

  return (
    <div className="shell">
      <div className="bar">
        <button type="button" onClick={() => setState(null)}>← Back</button>
        <strong style={{ flex: 1 }}>{state?.label ?? "Try"}</strong>
      </div>
      <div className="stage">
        {target.href && (
          <TrySandboxedFrame
            key={\`\${state?.project}:\${state?.versionId}:\${state?.visit}\`}
            frameRef={frameRef}
            src={target.href}
            title={state?.label ?? "Build"}
            expiresAt={target.expiresAt}
            onRetry={target.retry}
          />
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
`,
  );

  await viteBuild({
    root: harnessDir,
    logLevel: "silent",
    resolve: {
      alias: {
        react: join(ROOT, "node_modules", "react"),
        "react-dom/client": join(ROOT, "node_modules", "react-dom", "client.js"),
        "react-dom": join(ROOT, "node_modules", "react-dom"),
        "react/jsx-runtime": join(ROOT, "node_modules", "react", "jsx-runtime.js"),
      },
    },
    build: {
      outDir: join(tmpRoot, "harness-dist"),
      emptyOutDir: true,
      target: "es2022",
      rollupOptions: { output: { entryFileNames: "assets/ui-[hash].js" } },
    },
  });
  cpSync(join(tmpRoot, "harness-dist", "assets"), join(staticDir, "assets"), { recursive: true });
  writeFileSync(join(staticDir, "index.html"), readFileSync(join(tmpRoot, "harness-dist", "index.html"), "utf8"));
}

function isRemoteDistFresh(remoteDist) {
  const indexHtml = join(remoteDist, "index.html");
  const trySandboxHtml = join(remoteDist, "try-sandbox.html");
  const sriManifest = join(remoteDist, "sri-manifest.json");
  if (!existsSync(indexHtml) || !existsSync(trySandboxHtml) || !existsSync(sriManifest)) return false;
  const distMtime = Math.min(statSync(trySandboxHtml).mtimeMs, statSync(sriManifest).mtimeMs);
  const srcMtime = newestMtime([
    join(ROOT, "index.html"),
    join(ROOT, "try-sandbox.html"),
    join(ROOT, "src"),
    join(ROOT, "public"),
    join(ROOT, "vite.config.ts"),
    join(ROOT, "package.json"),
  ]);
  return srcMtime > 0 && distMtime > srcMtime;
}

test("try-relay UI E2E: real relay + encrypted tunnel, Vite + real Godot, save isolation, size prompt, cancel, lost, 404/503", { skip: browserSkip, timeout: 180_000 }, async () => {
  const staticDir = join(tmpRoot, "dist-remote");
  const remoteDist = join(ROOT, "dist-remote");
  if (isRemoteDistFresh(remoteDist)) {
    cpSync(remoteDist, staticDir, { recursive: true });
  } else {
    execFileSync(
      process.execPath,
      [join(ROOT, "node_modules", "vite", "bin", "vite.js"), "build", "--mode", "remote", "--outDir", staticDir],
      { cwd: ROOT, stdio: "pipe" },
    );
  }
  assert.ok(existsSync(join(staticDir, "try-sandbox.html")), "try-sandbox.html must exist in remote build");

  const viteDist = join(tmpRoot, "vite-demo");
  createViteDemoDist(viteDist);
  const optionalDist = join(tmpRoot, "vite-optional");
  createViteDemoDist(optionalDist);
  writeFileSync(
    join(optionalDist, "assets", "main.js"),
    `import { readCount, writeCount } from "./store.js";
const app=document.getElementById("app");
app.innerHTML='<div class="card"><h1>Optional Demo</h1></div>';
const p1 = fetch("/optional-missing.json").catch(() => {});
const ac = new AbortController();
const p2 = fetch("/assets/cancel-me.bin", { signal: ac.signal }).catch(() => {});
setTimeout(() => ac.abort(), 10);
window.__postPlayFetch = (url) => fetch(url).then((r) => r.status, () => -1);
Promise.all([p1, p2]).finally(() => { window.__viteReady = true; window.__viteCount = readCount(); });`,
  );
  // Large (~3 MB) build with a big asset so Range slicing is exercised (first 206 succeeds, later slice drops or stalls).
  const bigAssetDist = join(tmpRoot, "vite-big");
  mkdirSync(join(bigAssetDist, "assets"), { recursive: true });
  const bigBytes = Buffer.alloc(3 * 1024 * 1024, 0x41);
  writeFileSync(join(bigAssetDist, "assets", "big.bin"), bigBytes);
  writeFileSync(
    join(bigAssetDist, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8"><script>const GODOT_CONFIG = {"fileSizes":{"assets/big.bin":${bigBytes.byteLength}}};</script></head><body><script type="module" src="/assets/main.js"></script></body></html>`,
  );
  writeFileSync(
    join(bigAssetDist, "assets", "main.js"),
    `fetch("/assets/big.bin").then(r => r.arrayBuffer()).then(b => { window.__bigLen = b.byteLength; window.__viteReady = true; }).catch(e => { window.__bigErr = String(e); });`,
  );
  // Build that lists an extra file it never downloads + build served with unknown Content-Length.
  const extraListedDist = join(tmpRoot, "vite-extra-listed");
  createViteDemoDist(extraListedDist);
  writeFileSync(
    join(extraListedDist, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8"><script>const GODOT_CONFIG = {"fileSizes":{"assets/main.js":400,"assets/never-fetched.pck":4000000}};</script><link rel="stylesheet" href="/assets/style.css"></head><body><main id="app"></main><script type="module" src="/assets/main.js"></script></body></html>`,
  );
  const godotBuild = createAndExportGodotDemo(join(tmpRoot, "godot-demo"));

  await buildRelayHarness(staticDir);

  if (SAVE_SHOTS) mkdirSync(SHOTS_DIR, { recursive: true });

  const hostKey = loadOrCreateHostKeypair(join(tmpRoot, "host-keypair.json"));
  const HOST_ID = selfCertifyingHostId(hostKey.publicRaw);
  const relay = createRelayServer({ port: 0, staticDir, onEvent: () => {} });
  const relayAddr = await relay.listen();
  const relayUrl = `http://127.0.0.1:${relayAddr.port}`;
  const wsUrl = `ws://127.0.0.1:${relayAddr.port}/`;

  const previews = new Map([
    ["vite-a", [{ project: "vite-a", ref: "main", versionId: "pv_vitea001", distDir: viteDist, scratch: viteDist, pid: process.pid, running: true }]],
    ["vite-b", [{ project: "vite-b", ref: "main", versionId: "pv_viteb001", distDir: viteDist, scratch: viteDist, pid: process.pid, running: true }]],
    ["vite-opt", [{ project: "vite-opt", ref: "main", versionId: "pv_viteopt1", distDir: optionalDist, scratch: optionalDist, pid: process.pid, running: true }]],
    ["vite-big", [{ project: "vite-big", ref: "main", versionId: "pv_vitebig1", distDir: bigAssetDist, scratch: bigAssetDist, pid: process.pid, running: true }]],
    ["vite-extra", [{ project: "vite-extra", ref: "main", versionId: "pv_viteext1", distDir: extraListedDist, scratch: extraListedDist, pid: process.pid, running: true }]],
  ]);
  if (godotBuild.distDir) {
    previews.set("godot-demo", [{ project: "godot-demo", ref: "main", versionId: "pv_godot001", distDir: godotBuild.distDir, scratch: godotBuild.distDir, pid: process.pid, running: true }]);
  }

  let delayMs = 0;
  let failAssets = false;
  let dropBigAfterFirstSlice = false;
  let hangBigAfterFirstSlice = false;
  let stripContentLength = false;
  let pendingBigReleases = [];
  const releaseHungBig = () => {
    const fns = pendingBigReleases;
    pendingBigReleases = [];
    for (const fn of fns) fn();
  };
  const tryFrame = createTryFrameStore({
    listPreviews: (slug) => previews.get(slug) ?? [],
    readPreview: (slug, ref) => (previews.get(slug) ?? []).find((p) => p.ref === ref) ?? null,
    isOurPreview: () => true,
    previewBadge: () => ({ ok: true }),
    distDirForPreview: (rec) => rec.distDir,
  });

  const vsHandler = (req, res) => {
    const path = new URL(req.url || "/", "http://127.0.0.1").pathname;
    if (path === TRY_FRAME_PREFIX && req.method === "POST") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}");
        const out = tryFrame.issueToken({ project: body.project, versionId: body.versionId });
        res.statusCode = out.status;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(out.status === 200 ? { ok: true, url: out.url, expiresAt: out.expiresAt } : { ok: false, error: out.error }));
      });
      return;
    }
    if (isTryFrameAssetPath(path)) {
      if (path.endsWith("/cancel-me.bin")) {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.statusCode = 200;
            res.end(Buffer.alloc(1024));
          }
        }, 500);
        return;
      }
      if (path.endsWith("/big.bin")) {
        const range = String(req.headers.range || "");
        const m = /^bytes=(\d+)-/.exec(range);
        const start = m ? Number(m[1]) : 0;
        if (dropBigAfterFirstSlice && start >= 512 * 1024) {
          res.statusCode = 502;
          res.end("connection dropped mid-transfer");
          return;
        }
        if (hangBigAfterFirstSlice && start >= 512 * 1024) {
          pendingBigReleases.push(() => {
            if (!res.writableEnded) tryFrame.handleAssetRequest(req, res, path);
          });
          return;
        }
      }
      if (failAssets) {
        res.statusCode = 502;
        res.end("connection lost");
        return;
      }
      if (stripContentLength && req.method === "GET") {
        const origSetHeader = res.setHeader.bind(res);
        res.setHeader = (name, value) => {
          if (String(name).toLowerCase() === "content-length") return res;
          return origSetHeader(name, value);
        };
        if (req.headers.range) delete req.headers.range;
      }
      if (delayMs > 0) {
        setTimeout(() => tryFrame.handleAssetRequest(req, res, path), delayMs);
        return;
      }
      return tryFrame.handleAssetRequest(req, res, path);
    }
    res.statusCode = 404;
    res.end("not found");
  };

  const dispatch = createInProcessDispatcher(vsHandler);
  const host = createRelayHost({
    endpoint: wsUrl,
    hostId: HOST_ID,
    hostKey,
    WebSocketImpl: globalThis.WebSocket,
    backoff: { base: 5000 },
    redeem: async () => null,
    authenticate: async (token) => (token === "owner-tok" ? { deviceId: "owner-1", role: "owner" } : null),
    handleHttp: async (req) => dispatch({ ...req, headers: { ...req.headers, "x-vs-relay-device": "owner-1" } }),
    openWs: async () => { throw new Error("unexpected ws"); },
  });
  host.start();
  await new Promise((r) => setTimeout(r, 250));

  const cfg = {
    endpoint: "wss://relay.local/",
    hostId: HOST_ID,
    hostPubKey: Buffer.from(hostKey.publicRaw).toString("base64"),
    token: "owner-tok",
  };

  const browser = await pw.chromium.launch({
    executablePath: exe,
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--use-gl=angle",
      "--use-angle=swiftshader-webgl",
      "--enable-unsafe-swiftshader",
      "--ignore-gpu-blocklist",
      "--autoplay-policy=no-user-gesture-required",
    ],
  });

  const consoleLogs = [];
  const waitLog = async (substr, fromIdx = 0, timeoutMs = 45_000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      for (let i = fromIdx; i < consoleLogs.length; i++) {
        if (consoleLogs[i].includes(substr)) return { line: consoleLogs[i], idx: i };
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    return null;
  };

  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Performance.enable");
    page.on("console", (msg) => consoleLogs.push(msg.text()));

    await page.goto(relayUrl, { waitUntil: "networkidle" });
    await page.evaluate((c) => window.__ui.connect(c), cfg);

    // 1. Vite build: sandbox attrs + tap + save + reload + cross-project save isolation.
    await page.evaluate(() => window.__ui.open("vite-a", "pv_vitea001", "Demo A", 1));
    await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="playing"]', { timeout: 20_000 });
    const attrs = await page.evaluate(() => {
      const f = document.querySelector(".vs-try-relay-wrap > iframe");
      return {
        sandbox: f?.getAttribute("sandbox"),
        referrerPolicy: f?.getAttribute("referrerpolicy"),
        src: f?.getAttribute("src"),
      };
    });
    assert.equal(attrs.sandbox, "allow-scripts allow-forms allow-pointer-lock");
    assert.equal(attrs.referrerPolicy, "no-referrer");
    assert.equal(attrs.src, "/try-sandbox");

    const fA = page.frames().find((f) => f !== page.mainFrame());
    await fA.waitForFunction(() => window.__viteReady === true);
    await fA.click("#tap");
    await fA.click("#tap");
    await page.waitForTimeout(700);
    assert.equal(await fA.evaluate(() => window.__viteCount), 2);

    // Switch to vite-b: must NOT see vite-a's save.
    await page.evaluate(() => window.__ui.open("vite-b", "pv_viteb001", "Demo B", 1));
    await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="playing"]', { timeout: 20_000 });
    await page.waitForTimeout(300);
    const fB = page.frames().find((f) => f !== page.mainFrame());
    await fB.waitForFunction(() => window.__viteReady === true);
    assert.equal(await fB.evaluate(() => window.__viteCount), 0, "Project B must not read Project A's save");
    await fB.click("#tap");
    await page.waitForTimeout(700);
    assert.equal(await fB.evaluate(() => window.__viteCount), 1);

    // Switch back to vite-a: must still have 2 (never overwritten by vite-b).
    await page.evaluate(() => window.__ui.open("vite-a", "pv_vitea001", "Demo A", 2));
    await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="playing"]', { timeout: 20_000 });
    await page.waitForTimeout(300);
    const fA2 = page.frames().find((f) => f !== page.mainFrame());
    await fA2.waitForFunction(() => window.__viteReady === true);
    assert.equal(await fA2.evaluate(() => window.__viteCount), 2, "Project A save must stay isolated");

    // 2. Real Godot 4.7.2 game: size prompt (>25 MB), loading progress, cancel, playing, input, sound, save across reload.
    if (godotBuild.distDir) {
      await page.evaluate(() => window.__ui.open("godot-demo", "pv_godot001", "Relay Demo", 1));
      await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="confirm-size"]', { timeout: 15_000 });
      const promptText = await page.locator(".vs-try-relay-card").innerText();
      assert.match(promptText, /38 MB/);
      const btnBox = await page.locator(".vs-try-relay-btn-primary").boundingBox();
      assert.ok(btnBox && btnBox.height >= 44, "touch target must be >= 44px");

      if (SAVE_SHOTS) {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate(() => window.__ui.setTheme("dark"));
        await page.screenshot({ path: join(SHOTS_DIR, "phone-dark-size-prompt.png") });
        await page.evaluate(() => window.__ui.setTheme("light"));
        await page.screenshot({ path: join(SHOTS_DIR, "phone-light-size-prompt.png") });
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.evaluate(() => window.__ui.setTheme("dark"));
        await page.screenshot({ path: join(SHOTS_DIR, "desktop-dark-size-prompt.png") });
        await page.evaluate(() => window.__ui.setTheme("light"));
        await page.screenshot({ path: join(SHOTS_DIR, "desktop-light-size-prompt.png") });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate(() => window.__ui.setTheme("dark"));
      }

      // Cancel during loading
      delayMs = 80;
      await page.click(".vs-try-relay-btn-primary");
      await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="loading"]', { timeout: 10_000 });
      await page.waitForTimeout(350);
      const loadingText = await page.locator(".vs-try-relay-bytes").innerText();
      assert.match(loadingText, /of \d+ MB/);
      if (SAVE_SHOTS) {
        await page.evaluate(() => window.__ui.setTheme("dark"));
        await page.screenshot({ path: join(SHOTS_DIR, "phone-dark-loading.png") });
        await page.evaluate(() => window.__ui.setTheme("light"));
        await page.screenshot({ path: join(SHOTS_DIR, "phone-light-loading.png") });
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.evaluate(() => window.__ui.setTheme("dark"));
        await page.screenshot({ path: join(SHOTS_DIR, "desktop-dark-loading.png") });
        await page.evaluate(() => window.__ui.setTheme("light"));
        await page.screenshot({ path: join(SHOTS_DIR, "desktop-light-loading.png") });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate(() => window.__ui.setTheme("dark"));
      }
      await page.click('button:has-text("Cancel")');
      await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="cancelled"]', { timeout: 5_000 });
      delayMs = 0;

      // Retry -> confirm -> boot Godot!
      const gStartIdx = consoleLogs.length;
      const gT0 = Date.now();
      await page.click('button:has-text("Try again")');
      await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="confirm-size"]', { timeout: 10_000 });
      await page.click(".vs-try-relay-btn-primary");
      const ready1 = await waitLog("VSDEMO_READY", gStartIdx, 45_000);
      assert.ok(ready1, "Godot must start");
      const evalLog = await waitLog("VSDEMO_EVAL=42", gStartIdx, 5_000);
      assert.ok(evalLog, "Godot JavaScriptBridge.eval must return 42 without EvalError");
      const evalErr = consoleLogs.slice(gStartIdx).find((l) => l.includes("EvalError"));
      assert.equal(evalErr, undefined, `unexpected EvalError: ${evalErr}`);
      const godotLoadMs = Date.now() - gT0;
      await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="playing"]', { timeout: 15_000 });
      const shot1 = await page.locator(".vs-try-relay-wrap > iframe").screenshot();
      const frame2 = await waitLog("VSDEMO_FRAME", ready1.idx + 1, 10_000);
      assert.ok(frame2, "Godot frames must advance");
      const shot2 = await page.locator(".vs-try-relay-wrap > iframe").screenshot();
      assert.equal(shot1.equals(shot2), false, "Godot canvas pixels must change");

      const stageBox = await page.locator(".vs-try-relay-wrap > iframe").boundingBox();
      const tapIdx = consoleLogs.length;
      await page.mouse.click(stageBox.x + 195, stageBox.y + 260);
      await page.keyboard.press("Space");
      const tapLog = await waitLog("VSDEMO_TAP", tapIdx, 5_000);
      assert.ok(tapLog?.line.includes("sound=yes"), "Godot must react and play sound");
      await page.waitForTimeout(1000);

      if (SAVE_SHOTS) {
        await page.evaluate(() => window.__ui.setTheme("dark"));
        await page.screenshot({ path: join(SHOTS_DIR, "phone-dark-playing.png") });
        await page.evaluate(() => window.__ui.setTheme("light"));
        await page.screenshot({ path: join(SHOTS_DIR, "phone-light-playing.png") });
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.evaluate(() => window.__ui.setTheme("dark"));
        await page.screenshot({ path: join(SHOTS_DIR, "desktop-dark-playing.png") });
        await page.evaluate(() => window.__ui.setTheme("light"));
        await page.screenshot({ path: join(SHOTS_DIR, "desktop-light-playing.png") });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate(() => window.__ui.setTheme("dark"));
      }

      // Reload Godot and confirm save persisted!
      const reloadIdx = consoleLogs.length;
      await page.evaluate(() => window.__ui.open("godot-demo", "pv_godot001", "Relay Demo", 2));
      await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="confirm-size"]', { timeout: 10_000 });
      await page.click(".vs-try-relay-btn-primary");
      const ready2 = await waitLog("VSDEMO_READY", reloadIdx, 45_000);
      assert.ok(ready2 && !ready2.line.includes("taps=0"), `Godot save must persist across reload, got: ${ready2?.line}`);
      const metrics = await cdp.send("Performance.getMetrics");
      const mainHeapMB = Number(((metrics.metrics.find((m) => m.name === "JSHeapUsedSize")?.value || 0) / (1024 * 1024)).toFixed(1));
      let peakRssMB = null;
      let totalBrowserRssMB = null;
      try {
        const memInfo = await page.evaluate(async () => {
          const out = { jsHeapUsedMB: null, jsHeapTotalMB: null, wasmMemHint: null };
          const pm = performance?.memory;
          if (pm) {
            out.jsHeapUsedMB = Number((pm.usedJSHeapSize / (1024 * 1024)).toFixed(1));
            out.jsHeapTotalMB = Number((pm.totalJSHeapSize / (1024 * 1024)).toFixed(1));
          }
          return out;
        });
        const psOut = execFileSync("ps", ["-eo", "pid=,ppid=,rss=,args="], { encoding: "utf8" });
        const rows = psOut.trim().split("\n").filter((line) => line.includes("chromium") && line.includes("--type=renderer"));
        if (rows.length) {
          const rssList = rows.map((line) => Number(line.trim().split(/\s+/)[2] || 0));
          peakRssMB = Number((Math.max(...rssList) / 1024).toFixed(1));
          totalBrowserRssMB = Number((rssList.reduce((a, b) => a + b, 0) / 1024).toFixed(1));
        }
        void memInfo;
      } catch {
        // non-Linux
      }
      console.log("godot-e2e-metrics:", { godotLoadMs, mainHeapMB, peakRssMB, totalRendererRssMB: totalBrowserRssMB, ready1: ready1.line, ready2: ready2.line, tap: tapLog.line });
    } else {
      console.log("godot-e2e-skipped:", godotBuild.skip);
    }

    // 3. Lost connection shows plain message + Try again (no "relay"/"sandbox" wording).
    failAssets = true;
    await page.evaluate(() => window.__ui.open("vite-a", "pv_vitea001", "Demo A", 3));
    await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="lost"]', { timeout: 10_000 });
    const lostText = await page.locator(".vs-try-relay-card").innerText();
    assert.match(lostText, /Lost the connection to your computer/i);
    assert.doesNotMatch(lostText, /\b(relay|sandbox|sandboxed)\b/i);
    if (SAVE_SHOTS) {
      await page.evaluate(() => window.__ui.setTheme("dark"));
      await page.screenshot({ path: join(SHOTS_DIR, "phone-dark-lost.png") });
      await page.evaluate(() => window.__ui.setTheme("light"));
      await page.screenshot({ path: join(SHOTS_DIR, "phone-light-lost.png") });
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.evaluate(() => window.__ui.setTheme("dark"));
      await page.screenshot({ path: join(SHOTS_DIR, "desktop-dark-lost.png") });
      await page.evaluate(() => window.__ui.setTheme("light"));
      await page.screenshot({ path: join(SHOTS_DIR, "desktop-light-lost.png") });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => window.__ui.setTheme("dark"));
    }
    failAssets = false;
    await page.click('button:has-text("Try again")');
    await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="playing"]', { timeout: 15_000 });

    // 3b. Minor 3: phone playing bar has Reload >= 44px tall and never covers the iframe.
    const barReloadBtn = page.locator(".vs-try-relay-bar-btn");
    const barReloadBox = await barReloadBtn.boundingBox();
    const playingFrameBox = await page.locator(".vs-try-relay-wrap > iframe").boundingBox();
    assert.ok(barReloadBox && barReloadBox.height >= 44, `Reload button must be >= 44px tall on phone, got ${barReloadBox?.height}`);
    assert.ok(playingFrameBox && barReloadBox.y >= playingFrameBox.y + playingFrameBox.height - 1, "Reload bar must not cover the game iframe");

    // 3c. Major 1: optional non-root 404 + request aborted by the build itself still reach playing without notice.
    await page.evaluate(() => window.__ui.open("vite-opt", "pv_viteopt1", "Optional Demo", 1));
    await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="playing"]', { timeout: 15_000 });
    assert.equal(await page.locator('.vs-try-relay-bar[data-notice="true"]').count(), 0, "404 and caller abort must not trigger notice");
    // Post-play 404 must not show notice; post-play 502 shows unobtrusive notice without covering the game.
    const fOpt = page.frames().find((f) => f !== page.mainFrame());
    await fOpt.waitForFunction(() => window.__viteReady === true);
    assert.equal(await fOpt.evaluate(() => window.__postPlayFetch("/another-missing.json")), 404);
    await page.waitForTimeout(200);
    assert.equal(await page.locator('.vs-try-relay-bar[data-notice="true"]').count(), 0, "post-play 404 must not show notice");
    failAssets = true;
    await fOpt.evaluate(() => window.__postPlayFetch("/after-play.bin"));
    await page.waitForSelector('.vs-try-relay-bar[data-notice="true"]', { timeout: 10_000 });
    assert.equal(await page.locator('.vs-try-relay-wrap[data-relay-state="playing"]').count(), 1, "post-play drop must not cover the game");
    const noticeText = await page.locator(".vs-try-relay-notice").innerText();
    assert.doesNotMatch(noticeText, /\b(relay|sandbox|sandboxed)\b/i);
    failAssets = false;

    // 3d. Major 1: build listing extra files it never downloads & build with no Content-Length both reach playing.
    await page.evaluate(() => window.__ui.open("vite-extra", "pv_viteext1", "Extra Listed", 1));
    await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="playing"]', { timeout: 15_000 });
    stripContentLength = true;
    await page.evaluate(() => window.__ui.open("vite-a", "pv_vitea001", "Unknown Size", 6));
    await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="playing"]', { timeout: 15_000 });
    stripContentLength = false;

    // 3e. Major 1: mid-transfer drop on a non-root 3 MB file (first slice 206 OK, later slice 502) shows lost card, never playing!
    dropBigAfterFirstSlice = true;
    await page.evaluate(() => window.__ui.open("vite-big", "pv_vitebig1", "Big Drop", 1));
    await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="lost"]', { timeout: 15_000 });
    assert.match(await page.locator(".vs-try-relay-card").innerText(), /Lost the connection to your computer/i);
    dropBigAfterFirstSlice = false;
    await page.click('button:has-text("Try again")');
    await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="playing"]', { timeout: 15_000 });

    // 3f. Major 1: stalled download mid-transfer does NOT switch to playing at 650 ms; after 20 s shows
    // "The connection is slow" with Cancel and Try again, and recovers automatically when bytes resume!
    hangBigAfterFirstSlice = true;
    await page.evaluate(() => window.__ui.open("vite-big", "pv_vitebig1", "Big Stall", 2));
    await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="loading"]', { timeout: 15_000 });
    await page.waitForTimeout(1500);
    assert.equal(await page.locator('.vs-try-relay-wrap[data-relay-state="loading"]').count(), 1, "stalled download must stay in loading past 650 ms idle window");
    await page.waitForSelector('.vs-try-relay-overlay[data-stalled="true"]', { timeout: 25_000 });
    const stalledText = await page.locator(".vs-try-relay-card").innerText();
    assert.match(stalledText, /The connection is slow/i);
    assert.match(stalledText, /Cancel/i);
    assert.match(stalledText, /Try again/i);
    assert.doesNotMatch(stalledText, /\b(relay|sandbox|sandboxed)\b/i);
    hangBigAfterFirstSlice = false;
    releaseHungBig();
    await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="playing"]', { timeout: 15_000 });

    // 4. Not-yet-deployed relay (/try-sandbox 404 or 503) keeps TRY_RELAY_UNAVAILABLE_MESSAGE.
    for (const status of [404, 503]) {
      await page.route("**/try-sandbox", (route) => route.fulfill({ status, body: "missing" }));
      await page.evaluate((v) => window.__ui.open("vite-a", "pv_vitea001", "Demo A", v), 10 + status);
      await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="unavailable"]', { timeout: 10_000 });
      assert.equal(await page.locator(".vs-try-relay-card").innerText(), TRY_RELAY_UNAVAILABLE_MESSAGE);
      assert.doesNotMatch(TRY_RELAY_UNAVAILABLE_MESSAGE, /\b(relay|sandbox|sandboxed)\b/i);
      await page.unroute("**/try-sandbox");
    }

    // 4b. Self-navigation / reload inside the sandboxed frame destroys the bridge, stops saves, and shows Reload.
    await page.evaluate(() => window.__ui.open("vite-a", "pv_vitea001", "Demo A", 4));
    await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="playing"]', { timeout: 15_000 });
    const fReload = page.frames().find((f) => f !== page.mainFrame());
    await fReload.waitForFunction(() => window.__viteReady === true);
    await fReload.evaluate(() => { location.href = "/try-sandbox"; });
    await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="reloaded"]', { timeout: 10_000 });
    assert.equal(await page.locator(".vs-try-relay-wrap > iframe").count(), 0, "self-navigation must unmount iframe and destroy bridge");
    const reloadCardText = await page.locator(".vs-try-relay-card").innerText();
    assert.match(reloadCardText, /This build restarted itself, so saving was paused\. Reload to start fresh\./i);
    assert.doesNotMatch(reloadCardText, /\b(relay|sandbox|sandboxed)\b/i);
    await page.click('button:has-text("Reload")');
    await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="playing"]', { timeout: 15_000 });
    const fAfterReload = page.frames().find((f) => f !== page.mainFrame());
    await fAfterReload.waitForFunction(() => window.__viteReady === true);
    assert.equal(await fAfterReload.evaluate(() => window.__viteCount), 2, "save survives intentional Reload");

    // 4c. Rapid switch between two builds: trailing put from unloading vite-a must NOT land in vite-b.
    await page.evaluate(() => window.__ui.open("vite-a", "pv_vitea001", "Demo A", 5));
    await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="playing"]', { timeout: 15_000 });
    const fRapidA = page.frames().find((f) => f !== page.mainFrame());
    await fRapidA.waitForFunction(() => window.__viteReady === true);
    await fRapidA.click("#tap"); // now count 3 in vite-a memory (debounced)
    await page.evaluate(() => window.__ui.open("vite-b", "pv_viteb001", "Demo B", 5));
    await page.waitForSelector('.vs-try-relay-wrap[data-relay-state="playing"]', { timeout: 15_000 });
    await page.waitForTimeout(700);
    const fRapidB = page.frames().find((f) => f !== page.mainFrame());
    await fRapidB.waitForFunction(() => window.__viteReady === true);
    assert.equal(await fRapidB.evaluate(() => window.__viteCount), 1, "rapid switch must not leak vite-a trailing save into vite-b");

    // 5. Teardown on leaving Try leaves no mounted iframe.
    await page.evaluate(() => window.__ui.close());
    assert.equal(await page.locator(".vs-try-relay-wrap").count(), 0);
  } finally {
    await browser.close();
    host.stop();
    await relay.close();
  }
});
