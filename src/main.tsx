// FIRST import (E5_THREAT_MODEL.md §2 H3, idea-1460 E5-R2): evaluating remoteRelayTransport reads a relay pairing
// #hostId=&pub=&relay=&code= into memory and strips it with history.replaceState before any app/UI module runs.
// It depends on nothing but @noble/curves. Keep it above every other import.
import { pairingFragment } from "./remoteRelayTransport";
import { diagStep } from "./diagOverlay"; // installs the Android error overlay before any other app module can throw
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { RootErrorBoundary } from "./RootErrorBoundary";
import { start } from "./paseo";
import { startComposerQueueFlusher } from "./composerQueueWire";
import "./perfBoot";
import { loadUserName } from "./userName";
import { activeHost, activeMeshnetHost, isRemote, readSession, relayPinFor } from "./remoteSession";
import { RemotePairScreen } from "./RemotePairScreen";
import { installRelayFetchShim, relaySessionErrorMessage, resumeRelaySession, type RelayShim, type RelayShimState } from "./relayFetchShim";
import type { RelayConnectResult } from "./remoteRelayConnect";
import { FiveLeads, SpriteSheet } from "./demo";
import "./styles.css";
import "./boring.css";
import "./boring-fonts.css";

// ?cast=1 shows the whole cast for art review; it needs no daemon.
// ?five-leads=1 shows the five project leads at sidebar size (no labels on the top row).
const q = new URLSearchParams(location.search);
const cast = q.has("cast");
const five = q.has("five-leads");
// The remote build (APK, or the browser client a relay host serves) starts no local client: it pairs first. LAN/Meshnet
// opens the PC's own UI (RemotePairScreen, unchanged); a relay session runs <App /> here over the E2EE channel.
const remote = isRemote();
if (!cast && !five && !remote) {
  start();
  startComposerQueueFlusher();
  loadUserName();
}

// ---- E5-R2 relay session (remote build only) ----------------------------------------------------------------------------
const LAST_RELAY_KEY = "vs.remote.relay.last"; // localStorage: the relay host this device last ran a session with
const NO_RESUME_KEY = "vs.remote.relay.off"; // sessionStorage: Disconnect / Switch PC in this tab, so a reload shows the pair screen
const NOTICE_KEY = "vs.remote.relay.notice"; // sessionStorage: why the last session ended, shown once on the pair screen

const ss = (fn: (s: Storage) => string | null | void): string | null => {
  try {
    return fn(sessionStorage) ?? null;
  } catch {
    return null;
  }
};

/** The relay host to reconnect to on load, or null. Never when a LAN/Meshnet host is active (the APK path stays as it was). */
function autoResumeRelayId(): string | null {
  if (pairingFragment || ss((s) => s.getItem(NO_RESUME_KEY))) return null;
  const s = readSession();
  if (!s || activeMeshnetHost(s)) return null;
  let last: string | null = null;
  try {
    last = localStorage.getItem(LAST_RELAY_KEY);
  } catch {}
  if (last && relayPinFor(last)?.token) return last;
  const pin = activeHost(s)?.relay;
  return pin?.token ? pin.hostId : null;
}

let storeStarted = false;
let liveShim: RelayShim | null = null;

/** Leave a live session: the store keeps no state across, so the tab reloads into the pair screen. */
function leaveSession(notice: string) {
  liveShim?.uninstall();
  liveShim = null;
  ss((s) => s.setItem(NO_RESUME_KEY, "1"));
  if (notice) ss((s) => s.setItem(NOTICE_KEY, notice));
  location.reload();
}

function RemoteRoot() {
  const [resumeId] = useState(autoResumeRelayId);
  const [live, setLive] = useState<{ label: string } | null>(null);
  const [resuming, setResuming] = useState<string | null>(resumeId);
  const [notice, setNotice] = useState<string>(() => ss((s) => s.getItem(NOTICE_KEY)) ?? "");
  const [link, setLink] = useState<RelayShimState>("live");
  const once = useRef(false);

  const begin = (r: RelayConnectResult) => {
    liveShim?.uninstall();
    liveShim = installRelayFetchShim({
      client: r.client,
      // Re-handshake against the STORED pin and re-authenticate with the stored token (never a link, never another key).
      reconnect: async () => (await resumeRelaySession(r.relayId)).client,
      onFatal: (e) => leaveSession(relaySessionErrorMessage(e)),
      onState: setLink,
    });
    try {
      localStorage.setItem(LAST_RELAY_KEY, r.relayId);
    } catch {}
    ss((s) => {
      s.removeItem(NO_RESUME_KEY);
      s.removeItem(NOTICE_KEY);
    });
    if (!storeStarted) {
      storeStarted = true;
      start();
      startComposerQueueFlusher();
      loadUserName();
    }
    diagStep("relay session live; render App");
    setLive({ label: r.label });
  };

  const connect = (relayId: string) => {
    setResuming(relayId);
    setNotice("");
    resumeRelaySession(relayId).then(begin, (e) => {
      setResuming(null);
      setNotice(relaySessionErrorMessage(e));
    });
  };

  useEffect(() => {
    if (once.current) return;
    once.current = true;
    ss((s) => s.removeItem(NOTICE_KEY));
    if (resumeId) connect(resumeId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (live) {
    return (
      <>
        <App />
        <RelaySessionPill label={live.label} state={link} />
      </>
    );
  }
  if (resuming) {
    const label = readSession()?.hosts.find((h) => h.relay?.hostId === resuming)?.label || "your PC";
    return (
      <div className="remote-pair" data-testid="relay-resuming">
        <div className="remote-pair-card">
          <h1 className="remote-pair-title">Connecting to {label} over the relay…</h1>
          <button
            type="button"
            className="btn ghost remote-pair-forget"
            onClick={() => {
              ss((s) => s.setItem(NO_RESUME_KEY, "1"));
              location.reload();
            }}
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }
  return <RemotePairScreen key={notice} onRelaySession={begin} onRelayConnect={connect} relayNotice={notice} />;
}

/** The relay session's only chrome over <App />: state, Switch PC, Disconnect. Collapsed to a small pill by default. */
function RelaySessionPill({ label, state }: { label: string; state: RelayShimState }) {
  const [open, setOpen] = useState(false);
  const up = state === "live";
  return (
    <div
      data-testid="relay-session-pill"
      role="status"
      style={{
        position: "fixed",
        left: 8,
        bottom: "calc(8px + env(safe-area-inset-bottom, 0px))",
        zIndex: 2147483000,
        display: "flex",
        alignItems: "center",
        gap: 6,
        padding: "3px 6px",
        background: "var(--panel)",
        color: "var(--text)",
        border: `1px solid ${up ? "var(--line)" : "var(--coral)"}`,
        borderRadius: 6,
        fontSize: 12,
        boxShadow: "0 2px 8px rgba(0,0,0,.25)",
      }}
    >
      <button type="button" className="btn ghost small" aria-expanded={open} title={`End-to-end encrypted relay session with ${label}`} onClick={() => setOpen((v) => !v)}>
        <span style={{ color: up ? "var(--cyan-t)" : "var(--coral-t)" }}>{up ? "●" : "○"}</span> {up ? `Relay · ${label}` : "Reconnecting…"}
      </button>
      {open && (
        <>
          <button type="button" className="btn ghost small" data-testid="relay-switch" onClick={() => leaveSession("")}>
            Switch PC
          </button>
          <button type="button" className="btn ghost small" data-testid="relay-disconnect" onClick={() => leaveSession(`Disconnected from ${label}.`)}>
            Disconnect
          </button>
        </>
      )}
    </div>
  );
}

diagStep(remote ? "render RemoteRoot" : "render App");
createRoot(document.getElementById("root")!).render(<RootErrorBoundary>{remote ? <RemoteRoot /> : five ? <FiveLeads /> : cast ? <SpriteSheet /> : <App />}</RootErrorBoundary>);
