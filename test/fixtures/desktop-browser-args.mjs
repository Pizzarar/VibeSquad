// idea-2938: the WebView2 browser args the desktop shell ships (src-tauri/tauri.conf.json app.windows[].additionalBrowserArgs).
// Shared by the config test and the browser e2e, so the e2e launches Chromium with exactly the shipped args.
import { readFileSync } from "node:fs";

/** Chromium switch that turns off non-proxied UDP for WebRTC: no host/srflx candidates, no STUN, no TURN-over-UDP. */
export const DESKTOP_WEBRTC_ARG = "--webrtc-ip-handling-policy=disable_non_proxied_udp";

/** wry 0.57.1 default (src/webview2/mod.rs), dropped by wry as soon as additionalBrowserArgs is set. */
export const WRY_DEFAULT_WEBVIEW2_ARGS = ["--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection"];

const CONF_URL = new URL("../../src-tauri/tauri.conf.json", import.meta.url);

/** Args of the first desktop window, split on whitespace. Throws when the config has no windows or lost the policy. */
export function desktopBrowserArgs(conf = JSON.parse(readFileSync(CONF_URL, "utf8"))) {
  const w = conf?.app?.windows?.[0];
  if (!w) throw new Error("tauri config has no app.windows");
  const args = String(w.additionalBrowserArgs ?? "").split(/\s+/).filter(Boolean);
  if (!args.includes(DESKTOP_WEBRTC_ARG)) throw new Error(`window ${w.label} lost the WebRTC policy (${DESKTOP_WEBRTC_ARG})`);
  return args;
}
