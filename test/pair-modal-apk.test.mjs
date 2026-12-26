// Block A2d-2 (PLAN_ANDROID_MESHNET.md): PairDeviceModal Android APK download + empty meshnetHost QR fallback.
// idea-69 (PLAN_MESHNET_CA_STABILITY_69.md): Meshnet-IP-first defaults; explicit Home LAN renders via initialNetworkMode.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, describe, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";
import QRCode from "qrcode";
import { DEFAULT_RELEASE_REPO } from "../server/release.mjs";

const modalPath = resolve(import.meta.dirname, "..", "src", "PairDeviceModal.tsx");
const src = readFileSync(modalPath, "utf8");

// Transpile PairDeviceModal.tsx to a temporary .mjs module so we can both render <PairDeviceModal /> and call resolvePairModalUrls.
const dir = mkdtempSync(join(tmpdir(), "vs-pair-modal-apk-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const reactUrl = import.meta.resolve("react");
writeFileSync(
  join(dir, "TeamActions.mjs"),
  `import React from ${JSON.stringify(reactUrl)};\nexport function Modal({ title, children, footer }) { return React.createElement("div", { "data-title": title }, children, footer); }\n`,
);
writeFileSync(
  join(dir, "ui.mjs"),
  `import React from ${JSON.stringify(reactUrl)};\nexport function Ago({ iso }) { return React.createElement("span", null, iso); }\n`,
);
const phonePairLogicUrl = pathToFileURL(resolve(import.meta.dirname, "..", "src", "phonePairLogic.ts")).href;
const transpiled = transformSync("PairDeviceModal.tsx", src, { lang: "tsx", jsx: { runtime: "classic" } })
  .code.replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
  .replace('"react"', JSON.stringify(reactUrl))
  .replace('"./TeamActions"', '"./TeamActions.mjs"')
  .replace('"./ui"', '"./ui.mjs"')
  .replace('"./phonePairLogic"', JSON.stringify(phonePairLogicUrl))
  // Inline helpers are module-private; expose them from the transpiled copy only (no source change).
  .concat("\nexport { formatDeviceRoleBadge, pairStartInit };\n");
const modFile = join(dir, "PairDeviceModal.mjs");
writeFileSync(modFile, transpiled);
const { PairDeviceModal, resolvePairModalUrls, defaultPairNetworkMode, formatDeviceRoleBadge, pairStartInit, PINNED_RELEASE_REPO, isCleanPinnedGithubApkUrl, isSafeQrSvg, validGithubRelease } = await import(pathToFileURL(modFile).href);

function renderModal(initialPair, initialRole, initialNetworkMode, initialRelease) {
  return renderToStaticMarkup(React.createElement(PairDeviceModal, { onClose: () => {}, initialPair, initialRole, initialNetworkMode, initialRelease }));
}

const basePair = (overrides = {}) => ({
  code: "123456",
  pairUrl: "https://pc.example:4180/pair?code=123456",
  pairIpUrl: "https://100.64.0.10:4180/pair?code=123456",
  lanIp: "192.0.2.10",
  lanPairUrl: "https://192.0.2.10:4180/pair?code=123456",
  lanQrSvg: "<svg id='lan-qr'></svg>",
  lanAndroidApkUrl: "http://192.0.2.10:4180/VibeSquad.apk",
  androidApkHttpUrl: "http://100.64.0.10:4180/VibeSquad.apk",
  androidApkAvailable: true,
  androidApkSha256: { full: "CD".repeat(32), short: "CD".repeat(8) },
  caHttpUrl: "http://100.64.0.10:4180/ca.crt",
  caFingerprint: { full: "aa".repeat(32), short: "aaaa:aaaa" },
  meshnetHost: "pc.example",
  meshnetIp: "100.64.0.10",
  expiresAt: Date.now() + 300_000,
  qrSvg: "<svg id='host-qr'></svg>",
  qrSvgIp: "<svg id='ip-qr'></svg>",
  ...overrides,
});

describe("PairDeviceModal rendered APK download & gating", () => {
  test("idea-69: with both a Meshnet IP and a LAN IP the dialog defaults to Meshnet by IP (APK, pair link and QR)", () => {
    const html = renderModal(basePair());
    assert.match(html, /data-testid="download-android-apk"/);
    assert.match(html, /href="http:\/\/100\.64\.0\.10:4180\/VibeSquad\.apk"/);
    assert.match(html, /data-testid="pair-summary-text"[^>]*>.*?<b>NordVPN Meshnet<\/b>/);
    assert.match(html, /https:\/\/100\.64\.0\.10:4180\/pair\?code=123456/, "pair link is the Meshnet IP URL (pairIpUrl)");
    assert.match(html, /id='ip-qr'/, "QR is the Meshnet IP QR (qrSvgIp)");
    assert.doesNotMatch(html, /id='host-qr'|id='lan-qr'/);
  });

  test("idea-69: defaultPairNetworkMode is meshnet whenever a Meshnet IP exists; lan only without one", () => {
    assert.equal(defaultPairNetworkMode("100.64.0.10", "192.0.2.10"), "meshnet");
    assert.equal(defaultPairNetworkMode("100.64.0.10", null), "meshnet");
    assert.equal(defaultPairNetworkMode("", "192.0.2.10"), "lan");
    assert.equal(defaultPairNetworkMode(null, " 192.0.2.10 "), "lan");
    assert.equal(defaultPairNetworkMode(" ", ""), "meshnet");
    assert.equal(defaultPairNetworkMode(undefined, undefined), "meshnet");
  });

  test("idea-69: Home LAN is the default only when there is no Meshnet IP", () => {
    const html = renderModal(basePair({ meshnetIp: "", meshnetHost: "", pairUrl: "https://192.0.2.10:4180/pair?code=123456", pairIpUrl: "https://192.0.2.10:4180/pair?code=123456" }));
    assert.match(html, /data-testid="pair-summary-text"[^>]*>.*?<b>Home Wi-Fi<\/b>/);
    assert.match(html, /href="http:\/\/192\.0\.2\.10:4180\/VibeSquad\.apk"/);
    assert.match(html, /id='lan-qr'/);
  });

  test("renders Download VibeSquad.apk button with LAN URL when androidApkAvailable=true on LAN (Home LAN picked)", () => {
    const html = renderModal(basePair(), undefined, "lan");
    assert.match(html, /data-title="Pair a device"/);
    assert.match(html, /data-testid="pair-summary-text"[^>]*>.*?<b>Home Wi-Fi<\/b>/);
    assert.match(html, /data-testid="pair-summary-text"[^>]*>.*?Owner \(full access\)/);
    assert.match(html, /id='lan-qr'/);
    assert.match(html, /data-testid="download-android-apk"/);
    assert.match(html, /href="http:\/\/192\.0\.2\.10:4180\/VibeSquad\.apk"/);
    assert.match(html, /download="VibeSquad\.apk"/);
    assert.match(html, /⬇ Download VibeSquad\.apk \(Android\)/);
    assert.match(html, /The VibeSquad app needs no security certificate/);
    assert.match(html, /Install the app/);
    assert.match(html, /Scan the code in the app/);
    assert.match(html, /Tap Pair/);
    assert.match(html, /Scan inside the VibeSquad app/);
    assert.match(html, /<details[^>]*data-testid="pair-browser-details"/);
    assert.doesNotMatch(html, /<details[^>]*data-testid="pair-browser-details"[^>]*\bopen(?:=|\s|>)/);
    assert.match(html, /<details[^>]*data-testid="desktop-pair-hero"/);
    assert.doesNotMatch(html, /<details[^>]*data-testid="desktop-pair-hero"[^>]*\bopen(?:=|\s|>)/);
    assert.doesNotMatch(html, /1\. DOWNLOAD VIBESQUAD|2\. ENTER 6-DIGIT/);
    assert.doesNotMatch(html, /paseo|relay|#offer=/i);
  });

  test("renders Meshnet APK URL when lanIp is absent and androidApkAvailable=true", () => {
    const html = renderModal(basePair({ lanIp: null, lanPairUrl: null, lanAndroidApkUrl: null }));
    assert.match(html, /data-testid="download-android-apk"/);
    assert.match(html, /href="http:\/\/100\.64\.0\.10:4180\/VibeSquad\.apk"/);
  });

  test("folds the full CA SHA-256 fingerprint by default, showing Show full security code and Show full fingerprint", () => {
    const pair = basePair({ androidApkSha256: { full: "cd".repeat(32), short: "cdcdcdcd" } });
    const html = renderModal(pair);
    assert.ok(!html.includes(`<code class="small">${pair.caFingerprint.full}</code>`));
    assert.match(html, />Show full security code</);
    assert.doesNotMatch(html, />Hide full security code</);
    assert.match(html, /APK file fingerprint:/);
    assert.match(html, />Show full fingerprint</);
    assert.doesNotMatch(html, /file check code/);
  });

  test("withholds plain-HTTP APK link when androidApkSha256 is null or invalid", () => {
    for (const badSha of [null, undefined, { full: "", short: "" }, { full: "ab".repeat(31), short: "ab".repeat(8) }, { full: "zz".repeat(32), short: "zz".repeat(8) }]) {
      const html = renderModal(basePair({ androidApkAvailable: true, androidApkSha256: badSha }));
      assert.doesNotMatch(html, /data-testid="download-android-apk"/, `must hide HTTP APK link for ${JSON.stringify(badSha)}`);
      assert.doesNotMatch(html, /data-testid="android-apk-card"/);
      assert.match(html, /data-testid="android-apk-missing"/);
    }
  });

  test("no-app state shows one message, browser button, drops after-install labels, and folds QR behind I already have the app", () => {
    const html = renderModal(basePair({ androidApkAvailable: false }));
    assert.doesNotMatch(html, /data-testid="download-android-apk"/);
    assert.doesNotMatch(html, /data-testid="android-apk-card"/);
    assert.match(html, /data-testid="android-apk-missing"/);
    assert.match(html, /The phone app isn(?:'|&#x27;)t published yet\. Use a browser for now\./);
    assert.doesNotMatch(html, /data-testid="android-github-unavailable"/);
    assert.match(html, /data-testid="pair-no-app-browser-btn"[^>]*>Use a browser instead</);
    assert.doesNotMatch(html, /after you install the app/i);
    assert.match(html, /data-testid="pair-have-app-btn"[^>]*>I already have the app</);
    assert.doesNotMatch(html, /data-testid="pair-qr-box"/);
  });

  test("expired QR state says QR code expired", () => {
    const html = renderModal(basePair({ expiresAt: Date.now() - 1000 }));
    assert.match(html, /data-testid="pair-qr-status"[^>]*>QR code expired</);
  });

  test("hides APK link and QR/pairing link when meshnetHost, meshnetIp and lanIp are all empty", () => {
    const emptyPair = basePair({
      lanIp: null,
      lanPairUrl: null,
      lanQrSvg: null,
      lanAndroidApkUrl: null,
      meshnetHost: "",
      meshnetIp: "",
      androidApkHttpUrl: "",
      androidApkAvailable: true,
      pairUrl: "https://:4180/pair?code=123456",
      pairIpUrl: "https://:4180/pair?code=123456",
    });
    const urls = resolvePairModalUrls({ pair: emptyPair, meta: null, networkMode: "meshnet", useIpMode: false });
    assert.equal(urls.apkUrl, "");
    assert.equal(urls.androidApkAvailable, false);
    assert.equal(urls.activePairUrl, "");
    assert.equal(urls.activeQrSvg, "");

    const html = renderModal(emptyPair);
    assert.doesNotMatch(html, /data-testid="download-android-apk"/);
    assert.doesNotMatch(html, /data-testid="active-pair-url"/);
    assert.doesNotMatch(html, /https?:\/\/:4180/);
    assert.match(html, /data-testid="pair-lan-unavailable"/);
    assert.doesNotMatch(html, /data-testid="pair-no-network"/);
    assert.match(html, /data-testid="pair-lan-unavailable-retry"[^>]*>Retry</);
    assert.match(html, /data-testid="pair-lan-unavailable-heading">NO NETWORK AVAILABLE</);
    assert.doesNotMatch(html, /data-testid="pair-phone-steps"/);
    assert.match(html, /id="pair-lan-unavailable-text"[^>]*>No LAN or Meshnet address detected\./);
  });

  test("security: unsafe pairing and relay QR SVGs are blocked by isSafeQrSvg before rendering", () => {
    const evilSvg = "<svg onload='alert(1)'><script>alert(1)</script></svg>";
    const html = renderModal(
      basePair({
        qrSvg: evilSvg,
        qrSvgIp: evilSvg,
        lanQrSvg: evilSvg,
        relay: {
          endpoint: "wss://relay.example/ws",
          hostId: "host123",
          connected: true,
          link: "vibesquad://pair#hostId=host123&pub=abc&relay=wss%3A%2F%2Frelay.example%2Fws&code=123456",
          qrSvg: evilSvg,
        },
      }),
    );
    assert.doesNotMatch(html, /<script>/i);
    assert.doesNotMatch(html, /onload=/i);
    assert.match(html, /data-testid="pair-qr-invalid"/);
    assert.match(html, /data-testid="relay-qr-invalid"/);
  });
});

describe("resolvePairModalUrls — LAN & Meshnet APK URLs and availability", () => {
  test("selects lanAndroidApkUrl in Home LAN mode and androidApkHttpUrl in Meshnet mode (plain http for APK, idea-3773)", () => {
    const sample = basePair();
    const lan = resolvePairModalUrls({ pair: sample, meta: null, networkMode: "lan", useIpMode: false });
    assert.equal(lan.isLan, true);
    assert.equal(lan.androidApkAvailable, true);
    assert.equal(lan.apkUrl, "http://192.0.2.10:4180/VibeSquad.apk");

    const mesh = resolvePairModalUrls({ pair: sample, meta: null, networkMode: "meshnet", useIpMode: false });
    assert.equal(mesh.isLan, false);
    assert.equal(mesh.androidApkAvailable, true);
    assert.equal(mesh.apkUrl, "http://100.64.0.10:4180/VibeSquad.apk");
  });

  test("falls back to synthesized http://<ip>:<port>/VibeSquad.apk and meta fields when pair is loading", () => {
    const fromMetaLan = resolvePairModalUrls({
      pair: null,
      meta: { lanIp: "192.0.2.20", meshnetIp: "100.64.0.20", port: 4180, androidApkAvailable: true },
      networkMode: "lan",
      useIpMode: false,
    });
    assert.equal(fromMetaLan.androidApkAvailable, true);
    assert.equal(fromMetaLan.apkUrl, "http://192.0.2.20:4180/VibeSquad.apk");

    const fromMetaMesh = resolvePairModalUrls({
      pair: null,
      meta: { lanIp: null, meshnetIp: "100.64.0.20", port: 4180, androidApkAvailable: false },
      networkMode: "meshnet",
      useIpMode: false,
    });
    assert.equal(fromMetaMesh.androidApkAvailable, false);
    assert.equal(fromMetaMesh.apkUrl, "http://100.64.0.20:4180/VibeSquad.apk");
  });
});

describe("resolvePairModalUrls — empty meshnetHost QR & URL fallback", () => {
  test("uses meshnetIp when meshnetHost is empty even with default useIpMode=false", () => {
    const pairEmptyHost = basePair({
      lanIp: null,
      meshnetHost: "",
      meshnetIp: "100.64.0.10",
      pairUrl: "https://:4180/pair?code=654321&fp=abcdef0123456789",
      pairIpUrl: "https://100.64.0.10:4180/pair?code=654321&fp=abcdef0123456789",
      qrSvg: "<svg id='broken-empty-host'/>",
      qrSvgIp: "<svg id='scannable-ip-qr'/>",
    });

    const res = resolvePairModalUrls({
      pair: pairEmptyHost,
      meta: null,
      networkMode: "meshnet",
      useIpMode: false,
    });

    assert.equal(res.host, "100.64.0.10");
    assert.equal(res.effectiveIpMode, true);
    assert.equal(res.activePairUrl, "https://100.64.0.10:4180/pair?code=654321&fp=abcdef0123456789");
    assert.doesNotMatch(res.activePairUrl, /^https:\/\/:/);
    assert.equal(res.activeQrSvg, "<svg id='scannable-ip-qr'/>");

    const html = renderModal(pairEmptyHost);
    assert.match(html, /href="https:\/\/100\.64\.0\.10:4180\/pair\?code=654321&amp;fp=abcdef0123456789"/);
    assert.doesNotMatch(html, /https:\/\/:4180/);
  });

  test("repairs https://:<port> in pairUrl even if pairIpUrl is omitted", () => {
    const res = resolvePairModalUrls({
      pair: {
        code: "654321",
        meshnetHost: "",
        meshnetIp: "100.64.0.10",
        pairUrl: "https://:4180/pair?code=654321",
        qrSvg: "<svg id='fallback'/>",
      },
      meta: null,
      networkMode: "meshnet",
      useIpMode: false,
    });
    assert.equal(res.activePairUrl, "https://100.64.0.10:4180/pair?code=654321");
  });

  test("preserves meshnetHost QR when meshnetHost is set and useIpMode=false, and switches on useIpMode=true", () => {
    const pairWithHost = basePair({
      code: "111222",
      lanIp: null,
      meshnetHost: "pc.example",
      meshnetIp: "100.64.0.10",
      pairUrl: "https://pc.example:4180/pair?code=111222",
      pairIpUrl: "https://100.64.0.10:4180/pair?code=111222",
      qrSvg: "<svg id='host-qr'/>",
      qrSvgIp: "<svg id='ip-qr'/>",
    });

    const hostMode = resolvePairModalUrls({
      pair: pairWithHost,
      meta: null,
      networkMode: "meshnet",
      useIpMode: false,
    });
    assert.equal(hostMode.host, "pc.example");
    assert.equal(hostMode.effectiveIpMode, false);
    assert.equal(hostMode.activePairUrl, "https://pc.example:4180/pair?code=111222");
    assert.equal(hostMode.activeQrSvg, "<svg id='host-qr'/>");

    const ipMode = resolvePairModalUrls({
      pair: pairWithHost,
      meta: null,
      networkMode: "meshnet",
      useIpMode: true,
    });
    assert.equal(ipMode.effectiveIpMode, true);
    assert.equal(ipMode.activePairUrl, "https://100.64.0.10:4180/pair?code=111222");
    assert.equal(ipMode.activeQrSvg, "<svg id='ip-qr'/>");
  });
});

describe("idea-384 + idea-3773: desktop installer over https only, Android APK over plain http with SHA-256", () => {
  test("LAN path: installer is https, APK is plain http, and both show SHA-256 rows", () => {
    const html = renderModal(
      basePair({
        lanDesktopInstallerUrl: "https://192.0.2.10:4180/VibeSquad-setup.exe",
        lanAndroidApkUrl: "http://192.0.2.10:4180/VibeSquad.apk",
        desktopInstallerSha256: { full: "AB".repeat(32), short: "AB".repeat(8) },
        androidApkSha256: { full: "CD".repeat(32), short: "CD".repeat(8) },
      }),
      undefined,
      "lan",
    );
    assert.doesNotMatch(html, /http:\/\/[^"<\s]*VibeSquad-setup\.exe/i);
    assert.match(html, /href="https:\/\/192\.0\.2\.10:4180\/VibeSquad-setup\.exe"/);
    assert.match(html, /href="http:\/\/192\.0\.2\.10:4180\/VibeSquad\.apk"/);
    assert.match(html, /data-testid="desktop-installer-sha256"[^>]*>.*?ABABABABABABABAB/s);
    assert.match(html, /data-testid="android-apk-sha256"[^>]*>.*?CDCDCDCDCDCDCDCD/s);
    assert.doesNotMatch(html, /Direct HTTP link/);
  });

  test("an old server's http:// desktop installer link still upgrades to https, while APK stays plain http", () => {
    const html = renderModal(basePair({ lanDesktopInstallerUrl: "http://192.0.2.10:4180/VibeSquad-setup.exe" }));
    assert.doesNotMatch(html, /http:\/\/[^"<\s]*VibeSquad-setup\.exe/i);
    assert.match(html, /data-testid="desktop-installer-sha256"[^>]*>.*?not available yet/s);
    for (const networkMode of ["lan", "meshnet"]) {
      const u = resolvePairModalUrls({ pair: null, meta: { lanIp: "192.0.2.20", meshnetIp: "100.64.0.20", port: 4180, androidApkAvailable: true }, networkMode, useIpMode: false });
      assert.match(u.setupUrl, /^https:\/\//, networkMode);
      assert.match(u.apkUrl, /^http:\/\//, networkMode);
    }
  });
});

describe("U: owner-playtest role in the inline modal copies", () => {
  test("formatDeviceRoleBadge: PLAYTEST for owner-playtest; owner and bug-tester unchanged", () => {
    assert.equal(formatDeviceRoleBadge({ role: "owner-playtest", allowedTeams: null }), "PLAYTEST");
    assert.equal(formatDeviceRoleBadge({ role: "owner" }), null);
    assert.equal(formatDeviceRoleBadge({ role: "bug-tester", allowedTeams: ["efi", "ade"] }), "TESTER · efi, ade");
    assert.equal(formatDeviceRoleBadge({ role: "bug-tester", allowedTeams: [] }), "TESTER");
  });

  test("pairStartInit bodies: owner-playtest {role, allowedTeams:null}; owner and bug-tester unchanged", () => {
    const body = (r, t = []) => JSON.parse(pairStartInit(r, t).body);
    assert.deepEqual(body("owner-playtest", ["efi"]), { role: "owner-playtest", allowedTeams: null });
    assert.deepEqual(body("owner", ["efi"]), { role: "owner" });
    assert.deepEqual(body("bug-tester", ["efi"]), { role: "bug-tester", allowedTeams: ["efi"] });
    assert.equal(pairStartInit("owner-playtest", []).method, "POST");
  });

  test("rendered dialog shows the chosen role in the summary line (and switches cleanly via initialRole)", () => {
    assert.match(renderModal(basePair(), "owner"), /data-testid="pair-summary-text"[^>]*>.*?Owner \(full access\)/);
    assert.match(renderModal(basePair(), "owner-playtest"), /data-testid="pair-summary-text"[^>]*>.*?Playtest \(Godot addon\)/);
    assert.match(renderModal(basePair(), "bug-tester"), /data-testid="pair-summary-text"[^>]*>.*?Alpha Tester/);
    assert.match(renderModal(basePair(), "bug-tester"), /data-testid="pair-role-playtest"/, "tester blocked auto-expands role picker");
  });
});

describe("P1 (pto v1.2b): Playtest (Godot addon) compact panel", () => {
  const playtestPair = () =>
    basePair({
      lanIp: null,
      lanPairUrl: null,
      lanQrSvg: null,
      lanAndroidApkUrl: null,
      meshnetHost: "home-pc.example",
      meshnetIp: "100.64.0.10",
    });

  test("playtest mode renders the dock URL, CA fingerprint, 6-digit code (with expiry + New Code) and the three steps", () => {
    const html = renderModal(playtestPair(), "owner-playtest");
    assert.match(html, /data-testid="playtest-panel"/);
    assert.match(html, /data-testid="playtest-server-url"[^>]*>https:\/\/home-pc\.example:4180</);
    assert.match(html, /Copy URL/);
    assert.match(html, /data-testid="playtest-fingerprint"[^>]*>aaaa:aaaa</);
    assert.match(html, /data-testid="pairing-code-display"[^>]*>123456</);
    assert.match(html, /Expires in/);
    assert.match(html, /Copy Code/);
    assert.match(html, /↻ New Code/);
    assert.match(html, /In Godot, press F4 to open the VS dock and paste the URL\./);
    assert.match(html, /Confirm the fingerprint matches\./);
    assert.match(html, /Type the 6-digit code\./);
  });

  test("playtest mode has no phone QR, browser /ca.crt install or desktop-app section", () => {
    const html = renderModal(playtestPair(), "owner-playtest");
    assert.doesNotMatch(html, /Scan inside the VibeSquad app/);
    assert.doesNotMatch(html, /INSTALL ROOT CA/);
    assert.doesNotMatch(html, /Download \/ca\.crt/);
    assert.doesNotMatch(html, /data-testid="desktop-pair-hero"/);
    assert.doesNotMatch(html, /data-testid="download-desktop-app"/);
    assert.doesNotMatch(html, /data-testid="active-pair-url"/);
  });

  test("owner mode keeps the QR, security certificate install and desktop-app sections and renders no playtest panel", () => {
    const html = renderModal(basePair(), "owner");
    assert.match(html, /Scan inside the VibeSquad app/);
    assert.match(html, /TRUST THIS COMPUTER FIRST/);
    assert.match(html, /data-testid="desktop-pair-hero"/);
    assert.doesNotMatch(html, /data-testid="playtest-panel"/);
  });

  test("playtest URL prefers the Meshnet host and falls back to LAN only when no Meshnet host/IP exists", () => {
    const mesh = renderModal(playtestPair(), "owner-playtest");
    assert.match(mesh, /data-testid="playtest-server-url"[^>]*>https:\/\/home-pc\.example:4180</);
    const lanOnly = renderModal(basePair({ meshnetHost: "", meshnetIp: "" }), "owner-playtest");
    assert.match(lanOnly, /data-testid="playtest-server-url"[^>]*>https:\/\/192\.0\.2\.10:4180</);
    assert.doesNotMatch(lanOnly, /home-pc\.example/);
  });

  test("playtest URL still prefers the Meshnet host when LAN IP and Meshnet host are both present (default lan mode)", () => {
    const html = renderModal(basePair({ lanIp: "192.0.2.10", meshnetHost: "home-pc.example" }), "owner-playtest");
    assert.match(html, /data-testid="playtest-server-url"[^>]*>https:\/\/home-pc\.example:4180</);
    assert.doesNotMatch(html, /data-testid="playtest-server-url"[^>]*>https:\/\/192\.0\.2\.10/);
  });

  test("expired playtest code still offers a New Code button", () => {
    const html = renderModal(basePair({ expiresAt: Date.now() - 1000 }), "owner-playtest");
    assert.match(html, /Pairing code expired\./);
    assert.match(html, /↻ New Code/);
    assert.doesNotMatch(html, /data-testid="pairing-code-display"/);
  });

  test("only owner mode shows the Desktop App active-addresses hint; playtest and tester hide it", () => {
    assert.doesNotMatch(renderModal(basePair(), "owner-playtest"), /pair-server-addresses|Type either address/);
    assert.match(renderModal(basePair(), "owner"), /data-testid="pair-server-addresses"/);
    assert.doesNotMatch(renderModal(basePair(), "bug-tester"), /data-testid="pair-server-addresses"/);
  });

  test("Alpha Tester (bug-tester) render keeps QR + short security code and hides Desktop App, Root CA, and playtest panels", () => {
    const html = renderModal(basePair(), "bug-tester");
    assert.doesNotMatch(html, /data-testid="playtest-panel"/);
    assert.doesNotMatch(html, /TRUST THIS COMPUTER FIRST|INSTALL ROOT CA/);
    assert.doesNotMatch(html, /Download \/ca\.crt|Download security certificate/);
    assert.doesNotMatch(html, /data-testid="desktop-pair-hero"/);
    assert.match(html, /Scan inside the VibeSquad app|<svg/);
    assert.match(html, /data-testid="pair-security-code"[^>]*>.*?aaaa:aaaa/s);
  });

  test("playtest mode hides the Android APK card", () => {
    const html = renderModal(basePair({ androidApkAvailable: true }), "owner-playtest");
    assert.doesNotMatch(html, /data-testid="android-apk-card"/);
    assert.doesNotMatch(html, /data-testid="download-android-apk"/);
  });
});

describe("GitHub release APK download (Step 1 primary + local fallback)", () => {
  const GH_URL = "https://github.com/Pizzarar/VibeSquad/releases/download/beta/VibeSquad.apk";
  const GH_SHA = "99".repeat(32);
  const LOCAL_SHA = "cd".repeat(32);
  const validRel = {
    available: true,
    version: "0.4.1-beta.1",
    url: GH_URL,
    sha256: GH_SHA,
    qrSvg: "<svg id='gh-download-qr'></svg>",
  };

  test("shows GitHub QR/link/release-sha first with bold labels (no not-pairing caption) and folds local copy behind it", () => {
    const html = renderModal(
      basePair({ androidApkSha256: { full: LOCAL_SHA, short: "cdcdcdcdcdcdcdcd" } }),
      "owner",
      undefined,
      validRel,
    );
    assert.match(html, /data-testid="android-github-release"/);
    assert.match(html, /data-testid="download-android-github"[^>]*href="https:\/\/github\.com\/Pizzarar\/VibeSquad\/releases\/download\/beta\/VibeSquad\.apk"/);
    assert.match(html, /id='gh-download-qr'/);
    assert.match(html, /Scan with your phone camera to get the app/);
    assert.match(html, /Scan inside the VibeSquad app/);
    assert.doesNotMatch(html, /not pairing/i);
    assert.doesNotMatch(html, /NORMAL HTTPS · NO CERTIFICATE WARNING/);
    const ghShaDiv = html.match(/<div[^>]*data-testid="android-github-sha256"[^>]*>.*?<\/div>/s)?.[0] ?? "";
    assert.match(ghShaDiv, /9999999999999999/);
    assert.match(ghShaDiv, /file fingerprint:/);
    assert.doesNotMatch(ghShaDiv, /cdcdcdcd/);
    assert.match(html, /<details[^>]*data-testid="android-local-fallback"/);
    assert.doesNotMatch(html, /<details[^>]*data-testid="android-local-fallback"[^>]*\bopen(?:=|\s|>)/);
    assert.match(html, /Allow from this source/);
  });

  test("no release or offline falls back cleanly to local copy without any GitHub link", () => {
    const html = renderModal(basePair(), "owner", undefined, { available: false, reason: "offline" });
    assert.doesNotMatch(html, /data-testid="android-github-release"/);
    assert.doesNotMatch(html, /data-testid="download-android-github"/);
    assert.match(html, /data-testid="android-github-unavailable"/);
    assert.match(html, /data-testid="android-apk-card"/);
    assert.match(html, /Allow from this source/);
  });

  test("idea-3774: hides 'Use the copy on this computer instead' when GitHub release is available and no local APK exists", () => {
    const html = renderModal(basePair({ androidApkAvailable: false, androidApkHttpUrl: null, lanAndroidApkUrl: null }), "owner", undefined, validRel);
    assert.match(html, /data-testid="android-github-release"/);
    assert.doesNotMatch(html, /data-testid="android-local-fallback"/);
    assert.doesNotMatch(html, /isn&#x27;t published yet|isn't published yet/);
  });

  test("client repo pin matches server DEFAULT_RELEASE_REPO and rejects other repos", () => {
    assert.equal(PINNED_RELEASE_REPO, DEFAULT_RELEASE_REPO);
    assert.equal(isCleanPinnedGithubApkUrl(GH_URL), true);
    assert.equal(isCleanPinnedGithubApkUrl("https://github.com/other/VibeSquad/releases/download/v1.0.0/VibeSquad.apk"), false);
    assert.equal(isCleanPinnedGithubApkUrl("https://github.com/Pizzarar/other/releases/download/v1.0.0/VibeSquad.apk"), false);
    assert.equal(isCleanPinnedGithubApkUrl(`${GH_URL}?code=123456`), false);
    assert.equal(isCleanPinnedGithubApkUrl(`${GH_URL}#frag`), false);
    assert.equal(isCleanPinnedGithubApkUrl("https://github.com/Pizzarar/VibeSquad/releases/download/v1/../v2/VibeSquad.apk"), false);
    assert.equal(isCleanPinnedGithubApkUrl("https://github.com/Pizzarar/VibeSquad/releases/download/v1/./VibeSquad.apk"), false);
    assert.equal(isCleanPinnedGithubApkUrl("https://github.com/Pizzarar/VibeSquad/releases/download/%252e/VibeSquad.apk"), false);
    assert.equal(isCleanPinnedGithubApkUrl("https://github.com/Pizzarar/VibeSquad/releases/download/%252e%252e/VibeSquad.apk"), false);
    assert.equal(isCleanPinnedGithubApkUrl("https://github.com/Pizzarar/VibeSquad/releases/download/v1%252e0/VibeSquad.apk"), false);
    assert.equal(isCleanPinnedGithubApkUrl("https://github.com/Pizzarar/VibeSquad/releases/download/%2e%2e/VibeSquad.apk"), false);
    assert.equal(isCleanPinnedGithubApkUrl("https://github.com/Pizzarar/VibeSquad/releases/download/.%2e/VibeSquad.apk"), false);
    assert.equal(isCleanPinnedGithubApkUrl("https://github.com/Pizzarar/VibeSquad/releases/download/v1%2fbeta/VibeSquad.apk"), false);
    assert.equal(isCleanPinnedGithubApkUrl("https://github.com/Pizzarar/VibeSquad/releases/download/v1%252fbeta/VibeSquad.apk"), false);
    assert.equal(isCleanPinnedGithubApkUrl("https://github.com/Pizzarar/VibeSquad/releases/download/v1%5cbeta/VibeSquad.apk"), false);
    assert.equal(isCleanPinnedGithubApkUrl("https://github.com/Pizzarar/VibeSquad/releases/download/%zz/VibeSquad.apk"), false);
    assert.equal(isCleanPinnedGithubApkUrl("http://github.com/Pizzarar/VibeSquad/releases/download/beta/VibeSquad.apk"), false);
    assert.equal(validGithubRelease({ ...validRel, url: "https://github.com/evil/repo/releases/download/v1/VibeSquad.apk" }), null);
  });

  test("rejects GitHub release URLs with query strings or missing sha256", () => {
    const withQuery = renderModal(basePair(), "owner", undefined, { ...validRel, url: `${GH_URL}?code=123456` });
    assert.doesNotMatch(withQuery, /data-testid="android-github-release"/);
    const noSha = renderModal(basePair(), "owner", undefined, { ...validRel, sha256: "" });
    assert.doesNotMatch(noSha, /data-testid="android-github-release"/);
  });

  test("download QR SVG validator accepts clean qrcode SVGs and rejects scripts, handlers, and external refs", async () => {
    const realSvg = await QRCode.toString(GH_URL, { type: "svg", margin: 1 });
    assert.equal(isSafeQrSvg(realSvg), true, "real qrcode SVG must be accepted");
    assert.equal(isSafeQrSvg("<svg viewBox='0 0 10 10'><rect width='10' height='10'/></svg>"), true);
    const badSvgs = [
      "<svg><script>alert(1)</script></svg>",
      "<svg onload='alert(1)'></svg>",
      "<svg><rect onclick='alert(1)'/></svg>",
      "<svg><foreignObject><div>hi</div></foreignObject></svg>",
      "<svg><image href='https://evil.example/x.png'/></svg>",
      "<svg><use xlink:href='https://evil.example/x.svg#a'/></svg>",
      "<svg><a href='https://evil.example'><rect/></a></svg>",
      "<svg><path fill='url(https://evil.example/p)'/></svg>",
      "<svg style='background:url(https://evil.example)'></svg>",
      "<svg><path d='javascript:alert(1)'/></svg>",
      "<svg><path d='data:text/html,hi'/></svg>",
      "<svg><rect width='&#49;0'/></svg>",
      "<!DOCTYPE svg><svg></svg>",
      "<!-- comment --><svg></svg>",
      "<svg><div></div></svg>",
      "not svg at all",
    ];
    for (const bad of badSvgs) {
      assert.equal(isSafeQrSvg(bad), false, `must reject: ${bad}`);
      assert.equal(validGithubRelease({ ...validRel, qrSvg: bad }), null, `validGithubRelease must reject: ${bad}`);
    }
  });
});
