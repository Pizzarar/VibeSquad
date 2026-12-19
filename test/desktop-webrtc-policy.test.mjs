// idea-2938 (from idea-2891): the desktop shell's WebView2 must run with a browser-level WebRTC egress policy, because
// Chromium ignores CSP `webrtc 'block'` and a mock's srcdoc child frame can still open STUN/UDP (see
// test/mock-frame-sandbox-e2e.test.mjs, which launches Chromium with exactly these args and measures it).
import "./setup/hermetic.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DESKTOP_WEBRTC_ARG, WRY_DEFAULT_WEBVIEW2_ARGS, desktopBrowserArgs } from "./fixtures/desktop-browser-args.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (p) => readFileSync(root + p, "utf8");
const conf = JSON.parse(read("src-tauri/tauri.conf.json"));

test("every desktop window carries the WebRTC policy switch plus wry's WebView2 defaults", () => {
  const windows = conf.app?.windows ?? [];
  assert.ok(windows.length > 0, "tauri.conf.json declares the app windows");
  for (const w of windows) {
    const args = String(w.additionalBrowserArgs ?? "").split(/\s+/).filter(Boolean);
    assert.ok(args.includes(DESKTOP_WEBRTC_ARG), `${w.label}: needs ${DESKTOP_WEBRTC_ARG}, got ${JSON.stringify(args)}`);
    // Setting additionalBrowserArgs REPLACES wry's defaults, so they must be spelled out again.
    for (const d of WRY_DEFAULT_WEBVIEW2_ARGS) assert.ok(args.includes(d), `${w.label}: lost wry default ${d}`);
    // Exactly wry's complete default set plus the policy: nothing dropped, nothing unexplained added.
    assert.deepEqual([...args].sort(), [...WRY_DEFAULT_WEBVIEW2_ARGS, DESKTOP_WEBRTC_ARG].sort(), `${w.label}: unexpected arg set`);
    // Chromium/WebView2 159 do not contain the old --force-webrtc-ip-handling-policy switch (strings check of chrome and
    // msedge.dll 159.0.4402.55); a config using it would look protected and do nothing.
    assert.ok(!args.some((a) => a.startsWith("--force-webrtc-ip-handling-policy")), `${w.label}: dead --force- switch`);
    // wry's third conditional default, --proxy-server, comes from a window proxyUrl. With our own args it is dropped
    // silently, so a window that sets proxyUrl must add the matching switch by hand (and to WRY_DEFAULT_WEBVIEW2_ARGS).
    assert.equal(w.proxyUrl, undefined, `${w.label}: proxyUrl is ignored once additionalBrowserArgs is set; add --proxy-server`);
    // Several webviews sharing one data directory must use identical browser args (WebView2 refuses otherwise).
    assert.equal(String(w.additionalBrowserArgs), String(windows[0].additionalBrowserArgs), `${w.label}: args differ between windows`);
  }
  assert.deepEqual(desktopBrowserArgs(), String(windows[0].additionalBrowserArgs).split(/\s+/).filter(Boolean));
});

test("wry and tauri-runtime-wry are the versions whose WebView2 defaults were copied (re-check on upgrade)", () => {
  const lock = read("src-tauri/Cargo.lock");
  const ver = (name) => lock.match(new RegExp(`\\[\\[package\\]\\]\\nname = "${name}"\\nversion = "([^"]+)"`))?.[1];
  // wry 0.57.1 src/webview2/mod.rs:308-336 builds disable-features always, autoplay-policy when attributes.autoplay (wry
  // default true), proxy-server with a proxy config. On a wry bump, re-read that block and update WRY_DEFAULT_WEBVIEW2_ARGS.
  assert.equal(ver("wry"), "0.57.1", "wry changed: re-check its default WebView2 args against WRY_DEFAULT_WEBVIEW2_ARGS");
  // tauri-runtime-wry 2.12.3 never calls with_autoplay, so wry's autoplay default (true) holds. Re-check on a bump.
  assert.equal(ver("tauri-runtime-wry"), "2.12.3", "tauri-runtime-wry changed: re-check whether it still leaves wry autoplay on");
});

test("overlay configs do not replace the windows array (which would drop the policy on that build)", () => {
  const sign = JSON.parse(read("src-tauri/tauri.release-sign.conf.json"));
  assert.equal(sign.app?.windows, undefined, "release-sign overlay must not redefine app.windows");
});

test("desktopBrowserArgs refuses a config that lost the policy (null/boundary path)", () => {
  assert.throws(() => desktopBrowserArgs({ app: { windows: [{ label: "main" }] } }), /WebRTC policy/);
  assert.throws(() => desktopBrowserArgs({ app: {} }), /no app\.windows/);
  assert.throws(() => desktopBrowserArgs(null), /no app\.windows/);
});
