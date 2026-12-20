// idea-2938: the WebView2 browser args the desktop shell ships (src-tauri/tauri.conf.json app.windows[].additionalBrowserArgs).
// Shared by the config test and the browser e2e, so the e2e launches Chromium with exactly the shipped args.
import { readFileSync } from "node:fs";

/** Chromium switch that turns off non-proxied UDP for WebRTC: no host/srflx candidates, no STUN, no TURN-over-UDP. */
export const DESKTOP_WEBRTC_ARG = "--webrtc-ip-handling-policy=disable_non_proxied_udp";

/**
 * The COMPLETE set of args wry 0.57.1 builds when additionalBrowserArgs is unset (src/webview2/mod.rs:308-336), all of
 * which it drops once we set our own:
 *   - "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection": always.
 *   - "--autoplay-policy=no-user-gesture-required": when attributes.autoplay, which wry defaults to true (lib.rs:881) and
 *     tauri-runtime-wry 2.12.3 never changes (no with_autoplay call). The alert chime (src/App.tsx) plays without a gesture.
 *   - "--proxy-server=<scheme>://host:port": only with a window proxyUrl. The config sets none (asserted in the config test).
 */
export const WRY_DEFAULT_WEBVIEW2_ARGS = [
  "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection",
  "--autoplay-policy=no-user-gesture-required",
];

const CONF_URL = new URL("../../src-tauri/tauri.conf.json", import.meta.url);

/** Args of the first desktop window, split on whitespace. Throws when the config has no windows or lost the policy. */
export function desktopBrowserArgs(conf = JSON.parse(readFileSync(CONF_URL, "utf8"))) {
  const w = conf?.app?.windows?.[0];
  if (!w) throw new Error("tauri config has no app.windows");
  const args = String(w.additionalBrowserArgs ?? "").split(/\s+/).filter(Boolean);
  if (!args.includes(DESKTOP_WEBRTC_ARG)) throw new Error(`window ${w.label} lost the WebRTC policy (${DESKTOP_WEBRTC_ARG})`);
  return args;
}
