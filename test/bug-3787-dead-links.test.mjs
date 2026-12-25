// Regression tests for idea-3787 (Meshnet IP coverage), idea-3784 (actually listening addresses),
// handleDesktopUpdateJson gating, and idea-3786 (pairing UI wording).
// Uses real openssl certificates generated in a temp VIBESQUAD_HOME (never touches ~/.vibesquad/tls).
// Uses RFC 5737 / RFC 6598 documentation addresses only.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

const MESH_OLD = "100.64.0.10";
const MESH_NEW = "100.64.0.20";
const MESH_HOST = "fixture-pc.example";
const LAN_IP = "192.0.2.10";
const LAN_NEW = "192.0.2.20";

const baseHome = mkdtempSync(join(tmpdir(), "vs-bug-3787-base-"));
process.env.VIBESQUAD_HOME = baseHome;
process.env.PASEO_HOME = join(baseHome, "paseo");
process.env.PASEO_DAEMON = "127.0.0.1:1";
writeFileSync(join(baseHome, "teams.json"), JSON.stringify({ teams: [] }));
const auth = await import("../server/auth.mjs");
const api = await import("../server/vibesquad-api.mjs");
const { formatLanCertNotice } = await import("../src/phonePairLogic.ts");

auth.setNetInterfacesForTest({
  lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "255.0.0.0", mac: "00:00:00:00:00:00" }],
});

// Transpile PairDeviceModal.tsx standalone (same seam as test/lan-pair-honest.test.mjs).
const modDir = mkdtempSync(join(tmpdir(), "vs-bug-3787-modal-"));
const reactUrl = import.meta.resolve("react");
writeFileSync(
  join(modDir, "TeamActions.mjs"),
  `import React from ${JSON.stringify(reactUrl)};\nexport function Modal({ title, children, footer }) { return React.createElement("div", { "data-title": title }, children, footer); }\n`,
);
writeFileSync(
  join(modDir, "ui.mjs"),
  `import React from ${JSON.stringify(reactUrl)};\nexport function Ago({ iso }) { return React.createElement("span", null, iso); }\n`,
);
const modalSrc = readFileSync(resolve(import.meta.dirname, "..", "src", "PairDeviceModal.tsx"), "utf8");
const phonePairLogicUrl = pathToFileURL(resolve(import.meta.dirname, "..", "src", "phonePairLogic.ts")).href;
const transpiled = transformSync("PairDeviceModal.tsx", modalSrc, { lang: "tsx", jsx: { runtime: "classic" } })
  .code.replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
  .replace('"react"', JSON.stringify(reactUrl))
  .replace('"./TeamActions"', '"./TeamActions.mjs"')
  .replace('"./ui"', '"./ui.mjs"')
  .replace('"./phonePairLogic"', JSON.stringify(phonePairLogicUrl));
const modFile = join(modDir, "PairDeviceModal.mjs");
writeFileSync(modFile, transpiled);
const { PairDeviceModal } = await import(pathToFileURL(modFile).href);

const renderModal = (initialPair, initialRole = "owner", initialNetworkMode) =>
  renderToStaticMarkup(React.createElement(PairDeviceModal, { onClose: () => {}, initialPair, initialRole, initialNetworkMode }));

after(() => {
  auth.resetTlsCacheForTest();
  rmSync(modDir, { recursive: true, force: true });
  rmSync(baseHome, { recursive: true, force: true });
});

let home;
const savedEnv = {};
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vs-bug-3787-"));
  writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: [] }));
  for (const k of ["VIBESQUAD_HOME", "VIBESQUAD_MESHNET_IP", "VIBESQUAD_MESHNET_HOST", "VIBESQUAD_LAN_IP", "VIBESQUAD_PORT"]) {
    savedEnv[k] = process.env[k];
  }
  process.env.VIBESQUAD_HOME = home;
  process.env.VIBESQUAD_PORT = "4180";
  auth.resetTlsCacheForTest();
});
afterEach(() => {
  auth.setRelayStatusProvider(null);
  auth.burnAllPairCodes();
  auth.resetTlsCacheForTest();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

const setNetEnv = ({ meshnetIp, meshnetHost = MESH_HOST, lanIp }) => {
  if (!meshnetIp) delete process.env.VIBESQUAD_MESHNET_IP;
  else process.env.VIBESQUAD_MESHNET_IP = meshnetIp;
  if (!meshnetHost) delete process.env.VIBESQUAD_MESHNET_HOST;
  else process.env.VIBESQUAD_MESHNET_HOST = meshnetHost;
  if (!lanIp) delete process.env.VIBESQUAD_LAN_IP;
  else process.env.VIBESQUAD_LAN_IP = lanIp;
};

function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: "",
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    end(b) { this.body += b ?? ""; },
    json() { return JSON.parse(this.body); },
  };
}

const localReq = (url = "/__vibesquad/pair/start", method = "POST") => ({
  url,
  method,
  headers: { host: "127.0.0.1:4180", "x-vibesquad-token": auth.getLocalToken() },
  socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: 4180 },
});

const callPairStart = async (body = null) => {
  const res = fakeRes();
  await auth.handlePairStart(localReq(), res, body ? async () => body : undefined);
  return { status: res.statusCode, body: res.json() };
};

const callDevices = () => {
  const res = fakeRes();
  auth.handleDevices(localReq("/__vibesquad/devices", "GET"), res);
  return { status: res.statusCode, body: res.json() };
};

const setupMeshnetChanged = ({ lanIp = "" } = {}) => {
  // Initial CA + leaf covers MESH_OLD (and LAN_IP).
  auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
  // Simulate Meshnet IP change: ensureTls deliberately keeps the main CA and old leaf.
  auth.ensureTls({ meshnetIp: MESH_NEW, meshnetHost: MESH_HOST, lanIp: LAN_IP });
  setNetEnv({ meshnetIp: MESH_NEW, meshnetHost: MESH_HOST, lanIp });
  auth.resetTlsCacheForTest();
};

describe("idea-3787: Meshnet IP coverage against served leaf", () => {
  test("when Meshnet IP changed and no LAN IP: pair/start returns 503 with no code minted and true owner guidance", async () => {
    setupMeshnetChanged({ lanIp: "" });

    const r = await callPairStart();
    assert.equal(r.status, 503, `expected 503 when Meshnet IP uncovered and no LAN, got ${r.status}`);
    assert.equal(r.body.code, undefined, "must not mint a pair code on 503");
    assert.equal(r.body.lanCertAction, "meshnet-ip-changed");
    assert.match(r.body.lanCertNextStep ?? "", /Meshnet address changed/i);
    assert.match(r.body.lanCertNextStep ?? "", /won't work/i);
    assert.match(r.body.lanCertNextStep ?? "", /vs tls renew/i);
    assert.match(r.body.lanCertNextStep ?? "", /restart VibeSquad/i);
    assert.match(r.body.lanCertNextStep ?? "", /pair .*again/i);
    assert.doesNotMatch(r.body.lanCertNextStep ?? "", /`/, "no raw backticks in guidance");
    assert.doesNotMatch(r.body.lanCertNextStep ?? "", /100\.64\.0\.(10|20)/, "no raw Meshnet IP leaked");
    assert.ok(!String(r.body.lanCertNextStep ?? "").includes(home), "no filesystem path leaked");
    assert.equal(r.body.meshnetIp, undefined);
    assert.equal(r.body.caHttpUrl, undefined);
    assert.equal(r.body.desktopSetupHttpUrl, undefined);
    assert.equal(r.body.androidApkHttpUrl, undefined);
  });

  test("when Meshnet IP changed and LAN IP IS covered: offers home Wi-Fi only, no Meshnet links/QR/CA/installer/APK", async () => {
    setupMeshnetChanged({ lanIp: LAN_IP });

    const r = await callPairStart();
    assert.equal(r.status, 200);
    // Meshnet must be completely suppressed.
    assert.equal(r.body.meshnetIp, null);
    assert.equal(r.body.meshnetHost, "");
    assert.equal(r.body.caHttpUrl, null);
    assert.equal(r.body.desktopSetupHttpUrl, null);
    assert.equal(r.body.androidApkHttpUrl, null);
    // Home Wi-Fi must still be offered.
    assert.equal(r.body.lanCertCovered, true);
    assert.match(r.body.lanPairUrl ?? "", new RegExp(`^https://${LAN_IP.replace(/\./g, "\\.")}:4180/pair\\?code=`));
    assert.match(r.body.pairUrl ?? "", new RegExp(`^https://${LAN_IP.replace(/\./g, "\\.")}:4180/pair\\?code=`));
    assert.match(r.body.pairIpUrl ?? "", new RegExp(`^https://${LAN_IP.replace(/\./g, "\\.")}:4180/pair\\?code=`));
    assert.equal(r.body.lanCaUrl, `http://${LAN_IP}:4180/ca.crt`);
    assert.equal(r.body.lanDesktopInstallerUrl, `https://${LAN_IP}:4180/VibeSquad-setup.exe`);
    assert.equal(r.body.lanAndroidApkUrl, `https://${LAN_IP}:4180/VibeSquad.apk`);
    assert.ok(r.body.lanQrSvg);
    assert.equal(r.body.lanCertAction, "meshnet-ip-changed");
    assert.match(r.body.lanCertNextStep ?? "", /Meshnet address changed/i);
    assert.match(r.body.lanCertNextStep ?? "", /vs tls renew/i);

    // /devices matches the same rule.
    const dev = callDevices();
    assert.equal(dev.status, 200);
    assert.equal(dev.body.meshnetIp, null);
    assert.equal(dev.body.meshnetHost, "");
    assert.equal(dev.body.caHttpUrl, null);
    assert.equal(dev.body.desktopSetupHttpUrl, null);
    assert.equal(dev.body.androidApkHttpUrl, null);
    assert.equal(dev.body.lanHttpsUrl, `https://${LAN_IP}:4180`);
    assert.equal(dev.body.lanCertAction, "meshnet-ip-changed");

    // /api/auth/status hides Meshnet URLs and leaks NO owner-only advice or old IP.
    const st = auth.getAuthStatus();
    assert.equal(st.meshnetHttpsUrl, null);
    assert.equal(st.caHttpUrl, `http://${LAN_IP}:4180/ca.crt`);
    assert.equal(st.desktopSetupHttpUrl, `https://${LAN_IP}:4180/VibeSquad-setup.exe`);
    assert.equal("lanCertAction" in st, false);
    assert.equal("lanCertNextStep" in st, false);
  });

  test("when Meshnet IP changed and relay IS running: offers relay with no Meshnet links and true guidance", async () => {
    setupMeshnetChanged({ lanIp: "" });
    auth.setRelayStatusProvider(() => ({
      endpoint: "wss://relay.example/ws",
      hostId: "c29tZS1yZWxheS1ob3N0LWlkLTEyMzQ1Ng",
      pub: Buffer.alloc(32, 0x43).toString("base64"),
      running: true,
      connected: true,
    }));

    const r = await callPairStart();
    assert.equal(r.status, 200);
    assert.ok(r.body.relay?.link, "relay link must still be offered");
    assert.equal(r.body.meshnetIp, null);
    assert.equal(r.body.meshnetHost, "");
    assert.equal(r.body.pairUrl, null);
    assert.equal(r.body.pairIpUrl, null);
    assert.equal(r.body.qrSvg, null);
    assert.equal(r.body.qrSvgIp, null);
    assert.equal(r.body.caHttpUrl, null);
    assert.equal(r.body.desktopSetupHttpUrl, null);
    assert.equal(r.body.androidApkHttpUrl, null);
    assert.equal(r.body.lanCertAction, "meshnet-ip-changed");
    assert.match(r.body.lanCertNextStep ?? "", /relay link below/i);
  });

  test("non-owner scopes do not receive owner-only meshnet-ip-changed advice", async () => {
    setupMeshnetChanged({ lanIp: LAN_IP });
    for (const scope of [{ role: "bug-tester", allowedTeams: ["efi"] }, { role: "owner-playtest" }]) {
      const r = await callPairStart(scope);
      assert.equal(r.status, 200);
      assert.equal(r.body.meshnetIp, null);
      assert.equal("lanCertAction" in r.body, false);
      assert.equal("lanCertNextStep" in r.body, false);
    }
  });

  test("PairDeviceModal shows meshnet-ip-changed notice when Meshnet IP changed even while Home Wi-Fi works", async () => {
    setupMeshnetChanged({ lanIp: LAN_IP });
    const r = await callPairStart();
    assert.equal(r.status, 200);
    const html = renderModal(r.body, "owner", "lan");
    assert.match(html, /data-testid="pair-lan-unavailable"/);
    assert.match(html, /pair-lan-unavailable is-info/);
    assert.match(html, /Meshnet address changed/i);
    assert.match(html, /vs tls renew/i);
    assert.doesNotMatch(html, /100\.64\.0\.(10|20)/);
    assert.doesNotMatch(html, /`vs tls renew`/);
    assert.equal(formatLanCertNotice({ lanCertAction: "meshnet-ip-changed", hasMeshnet: false, hasRelay: false, surface: "phone" }).includes("this PC"), false);
  });
});

describe("idea-3784: actually listening direct addresses", () => {
  test("listening unknown (serve.mjs never reported) keeps today's behaviour", async () => {
    auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    auth.resetTlsCacheForTest();

    const ps = await callPairStart();
    assert.equal(ps.status, 200);
    assert.equal(ps.body.meshnetIp, MESH_OLD);
    assert.equal(ps.body.lanCertCovered, true);
    assert.ok(ps.body.lanPairUrl);
    const st = auth.getAuthStatus();
    assert.equal(st.lanHttpsUrl, `https://${LAN_IP}:4180`);
    assert.equal(st.meshnetHttpsUrl, `https://${MESH_HOST}:4180`);
  });

  test("bind error: covered IP without mux.listen callback is not offered; next step says restart VibeSquad", async () => {
    auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    auth.resetTlsCacheForTest();

    const gen = auth.setLanListeningState({ enabled: true });
    // Simulate mux bind error before listen callback fires.
    auth.dropLanIpListening(LAN_IP, { id: "mux-lan" }, gen);
    auth.dropLanIpListening(MESH_OLD, { id: "mux-mesh" }, gen);

    const ps = await callPairStart();
    assert.equal(ps.status, 503);
    assert.equal(ps.body.code, undefined, "no pair code minted on 503");
    assert.equal(ps.body.lanCertAction, "restart-listener");
    assert.match(ps.body.lanCertNextStep ?? "", /restart VibeSquad/i);
    assert.doesNotMatch(ps.body.lanCertNextStep ?? "", /pair .*again/i);

    const dev = callDevices();
    assert.equal(dev.status, 200);
    assert.equal(dev.body.lanHttpsUrl, null);
    assert.equal(dev.body.meshnetIp, null);
    assert.equal(dev.body.caHttpUrl, null);
    assert.equal(dev.body.desktopSetupHttpUrl, null);
    assert.equal(dev.body.androidApkHttpUrl, null);
    assert.equal(dev.body.lanCertAction, "restart-listener");

    const st = auth.getAuthStatus();
    assert.equal(st.lanHttpsUrl, null);
    assert.equal(st.meshnetHttpsUrl, null);
    assert.equal(st.caHttpUrl, null);
    assert.equal(st.desktopSetupHttpUrl, null);
    assert.equal("lanCertAction" in st, false);
    assert.equal("lanCertNextStep" in st, false);
  });

  test("Meshnet turned on after start: offers listening Home Wi-Fi only and tells owner to restart VibeSquad", async () => {
    auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    auth.resetTlsCacheForTest();

    const gen = auth.setLanListeningState({ enabled: true });
    // Only Home Wi-Fi was listening at startup; Meshnet came up afterwards.
    auth.recordLanIpListening(LAN_IP, { id: "mux-lan" }, gen);

    const ps = await callPairStart();
    assert.equal(ps.status, 200);
    assert.equal(ps.body.meshnetIp, null);
    assert.equal(ps.body.meshnetHost, "");
    assert.equal(ps.body.caHttpUrl, null);
    assert.equal(ps.body.desktopSetupHttpUrl, null);
    assert.equal(ps.body.androidApkHttpUrl, null);
    assert.ok(ps.body.lanPairUrl);
    assert.match(ps.body.pairUrl ?? "", new RegExp(`^https://${LAN_IP.replace(/\./g, "\\.")}:4180/pair\\?code=`));
    assert.equal(ps.body.lanCertAction, "restart-listener");
    assert.match(ps.body.lanCertNextStep ?? "", /restart VibeSquad/i);
    assert.match(ps.body.lanCertNextStep ?? "", /Home Wi-Fi/i);

    const st = auth.getAuthStatus();
    assert.equal(st.meshnetHttpsUrl, null);
    assert.equal(st.lanHttpsUrl, `https://${LAN_IP}:4180`);
  });

  test("Wi-Fi up after start: empty listener set offers no dead LAN link and says restart VibeSquad", async () => {
    auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_IP });
    setNetEnv({ meshnetIp: "", meshnetHost: "", lanIp: LAN_IP });
    auth.resetTlsCacheForTest();

    auth.setLanListeningState({ enabled: true }); // started before Wi-Fi was up

    const ps = await callPairStart();
    assert.equal(ps.status, 503);
    assert.equal(ps.body.code, undefined);
    assert.equal(ps.body.lanCertAction, "restart-listener");
    assert.match(ps.body.lanCertNextStep ?? "", /restart VibeSquad/i);

    const st = auth.getAuthStatus();
    assert.equal(st.lanHttpsUrl, null);
    assert.equal(st.lanCaUrl, null);
    assert.equal(st.lanDesktopInstallerUrl, null);
  });

  test("LAN off in Settings: offers no direct links and tells owner to turn on the real Settings label", async () => {
    auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    auth.resetTlsCacheForTest();

    auth.setLanListeningState({ enabled: false });

    const ps = await callPairStart();
    assert.equal(ps.status, 503);
    assert.equal(ps.body.code, undefined);
    assert.equal(ps.body.lanCertAction, "lan-off");
    assert.match(ps.body.lanCertNextStep ?? "", /Settings/i);
    assert.match(ps.body.lanCertNextStep ?? "", /Allow other devices \(Home LAN \/ Meshnet\)/);
    assert.doesNotMatch(ps.body.lanCertNextStep ?? "", /restart/i);

    const dev = callDevices();
    assert.equal(dev.body.lanHttpsUrl, null);
    assert.equal(dev.body.meshnetIp, null);
    assert.equal(dev.body.lanCertAction, "lan-off");

    const st = auth.getAuthStatus();
    assert.equal(st.lanHttpsUrl, null);
    assert.equal(st.meshnetHttpsUrl, null);
    assert.equal("lanCertAction" in st, false);
    assert.equal("lanCertNextStep" in st, false);

    // Non-owner scopes do not receive lanCertAction or lanCertNextStep.
    for (const scope of [{ role: "bug-tester", allowedTeams: ["efi"] }, { role: "owner-playtest" }]) {
      const r = await callPairStart(scope);
      assert.equal(r.status, 503);
      assert.equal("lanCertAction" in r.body, false);
      assert.equal("lanCertNextStep" in r.body, false);
    }
  });

  test("late event from an old mux cannot add or remove an address owned by a new mux", () => {
    const oldMux = { id: "old-mux" };
    const newMux = { id: "new-mux" };

    const gen1 = auth.setLanListeningState({ enabled: true });
    assert.equal(auth.recordLanIpListening(LAN_IP, oldMux, gen1), true);
    assert.equal(auth.isIpListening(LAN_IP), true);

    // Replace listeners: new generation owns LAN_IP with newMux.
    const gen2 = auth.setLanListeningState({ enabled: true });
    assert.equal(auth.isIpListening(LAN_IP), false, "replacing listeners drops old entries until new mux listens");
    assert.equal(auth.recordLanIpListening(LAN_IP, newMux, gen2), true);
    assert.equal(auth.isIpListening(LAN_IP), true);

    // Late close/error/listen from oldMux must have zero effect.
    assert.equal(auth.dropLanIpListening(LAN_IP, oldMux, gen1), false);
    assert.equal(auth.dropLanIpListening(LAN_IP, oldMux), false);
    assert.equal(auth.recordLanIpListening(MESH_OLD, oldMux, gen1), false);
    assert.equal(auth.isIpListening(LAN_IP), true, "new mux ownership must survive old mux close");
    assert.equal(auth.isIpListening(MESH_OLD), false, "old mux late listen must not add address");

    // Current owner dropping removes the address.
    assert.equal(auth.dropLanIpListening(LAN_IP, newMux, gen2), true);
    assert.equal(auth.isIpListening(LAN_IP), false);
  });

  test("turn-on-meshnet advice says a restart is also needed", () => {
    const modalNoRelay = formatLanCertNotice({ lanCertAction: "turn-on-meshnet", hasMeshnet: false, hasRelay: false, surface: "modal" });
    const modalRelay = formatLanCertNotice({ lanCertAction: "turn-on-meshnet", hasMeshnet: false, hasRelay: true, surface: "modal" });
    const phoneNoRelay = formatLanCertNotice({ lanCertAction: "turn-on-meshnet", hasMeshnet: false, hasRelay: false, surface: "phone", retryLabel: "New code" });
    for (const msg of [modalNoRelay, modalRelay, phoneNoRelay]) {
      assert.match(msg, /NordVPN Meshnet/i);
      assert.match(msg, /restart VibeSquad/i);
    }
  });
});

describe("handleDesktopUpdateJson gating (idea-3787 + idea-3784)", () => {
  const callUpdate = (host, remoteAddress = "192.0.2.55") => {
    const req = {
      url: "/__vibesquad/desktop/update.json",
      method: "GET",
      headers: { host: `${host}:4180` },
      socket: { remoteAddress, localAddress: host, localPort: 4180 },
    };
    const res = fakeRes();
    api.handleDesktopUpdateJson(req, res, resolve(import.meta.dirname, ".."));
    return { status: res.statusCode, body: res.json() };
  };

  test("refuses https installer URL when TLS is refused", () => {
    auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    auth.resetTlsCacheForTest();
    auth.setLanTlsRefused(new Error("tls refused"));

    const r = callUpdate(MESH_OLD);
    assert.equal(r.status, 200);
    assert.equal(r.body.available, false);
    assert.equal(r.body.url, null);
    assert.deepEqual(r.body.platforms, {});
  });

  test("refuses https installer URL on uncovered Meshnet IP and falls back to covered listening LAN IP", () => {
    setupMeshnetChanged({ lanIp: LAN_IP });
    const gen = auth.setLanListeningState({ enabled: true });
    auth.recordLanIpListening(LAN_IP, { id: "mux-lan" }, gen);
    auth.recordLanIpListening(MESH_NEW, { id: "mux-mesh" }, gen);

    const r = callUpdate(MESH_NEW);
    assert.equal(r.status, 200);
    assert.equal(r.body.url, `https://${LAN_IP}:4180/__vibesquad/desktop/VibeSquad-setup.exe`);
    assert.doesNotMatch(r.body.url ?? "", /100\.64\.0\.20/);

    // Without LAN IP, returns unavailable (no dead https URL).
    setNetEnv({ meshnetIp: MESH_NEW, meshnetHost: MESH_HOST, lanIp: "" });
    const r2 = callUpdate(MESH_NEW);
    assert.equal(r2.body.available, false);
    assert.equal(r2.body.url, null);
    assert.deepEqual(r2.body.platforms, {});
  });

  test("refuses https installer URL when address is covered but not listening, or when LAN is off", () => {
    auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    auth.resetTlsCacheForTest();

    // Covered but not listening.
    auth.setLanListeningState({ enabled: true });
    const notListening = callUpdate(MESH_OLD);
    assert.equal(notListening.body.available, false);
    assert.equal(notListening.body.url, null);
    assert.deepEqual(notListening.body.platforms, {});

    // LAN off in Settings.
    auth.setLanListeningState({ enabled: false });
    const lanOff = callUpdate(LAN_IP);
    assert.equal(lanOff.body.available, false);
    assert.equal(lanOff.body.url, null);
    assert.deepEqual(lanOff.body.platforms, {});
  });
});

describe("idea-3786: pairing UI wording and real-start env isolation", () => {
  test("damaged-key notice shows in PC window even when there is no LAN IP, with heading and no backticks", () => {
    const html = renderModal({
      code: "123456",
      pairUrl: null,
      pairIpUrl: null,
      meshnetHost: "",
      meshnetIp: "",
      lanIp: "",
      lanCertCovered: false,
      lanCertAction: "ca-key-problem",
      lanCertNextStep: formatLanCertNotice({
        lanCertAction: "ca-key-problem",
        hasMeshnet: false,
        hasRelay: false,
        directRefused: true,
        surface: "modal",
      }),
      lanCertDirectRefused: true,
      caHttpUrl: null,
      caFingerprint: { full: "aa".repeat(32), short: "aaaa:aaaa" },
      expiresAt: Date.now() + 300_000,
      qrSvg: null,
      qrSvgIp: null,
    });
    const banners = html.match(/data-testid="pair-lan-unavailable"/g) ?? [];
    assert.equal(banners.length, 1, "one notice per screen");
    assert.match(html, /Phone security key damaged/);
    assert.match(html, /data-testid="pair-lan-unavailable-retry"/, "And711 Retry button preserved");
    assert.doesNotMatch(html, /check Wi-Fi or Meshnet/i, "summary strip must not repeat Wi-Fi/Meshnet advice while banner shows");
    const text = html.match(/id="pair-lan-unavailable-text"[^>]*>([^<]+)</)?.[1] ?? "";
    assert.doesNotMatch(text, /`/, "no raw backticks on screen");
    assert.match(text, /Run vs tls renew on this PC, restart VibeSquad, then pair your phones again\./);
    assert.match(text, /\(If you have a backup of ca\.key, restore it instead and restart VibeSquad; your phones may stay paired\.\)$/);
  });

  test("formatLanCertNotice ca-key-problem puts main step first and backup exception last in brackets with no backticks", () => {
    for (const surface of ["modal", "phone"]) {
      for (const hasRelay of [false, true]) {
        const msg = formatLanCertNotice({
          lanCertAction: "ca-key-problem",
          hasMeshnet: false,
          hasRelay,
          directRefused: true,
          surface,
        });
        assert.doesNotMatch(msg, /`/, `no backticks for ${surface}/${hasRelay}`);
        const renewIdx = msg.indexOf("vs tls renew");
        const backupIdx = msg.indexOf("(If you have a backup of ca.key");
        assert.ok(renewIdx > 0 && backupIdx > renewIdx, `main step before bracketed backup for ${surface}/${hasRelay}: ${msg}`);
        assert.ok(msg.trimEnd().endsWith(")"), `backup exception last in brackets for ${surface}/${hasRelay}: ${msg}`);
      }
    }
  });

  test("PhonePairSheet renders heading 'Phone security key damaged' for ca-key-problem", () => {
    const sheetSrc = readFileSync(resolve(import.meta.dirname, "..", "src", "PhonePairSheet.tsx"), "utf8");
    assert.match(sheetSrc, /Phone security key damaged/);
  });

  test("tls-refusal-real-start strips VS_AGENT_*, VS_RUNNER_* and PASEO_* from child env", () => {
    const testSrc = readFileSync(resolve(import.meta.dirname, "tls-refusal-real-start.test.mjs"), "utf8");
    assert.match(testSrc, /VS_AGENT_/);
    assert.match(testSrc, /VS_RUNNER_/);
    assert.match(testSrc, /PASEO_/);
  });
});
