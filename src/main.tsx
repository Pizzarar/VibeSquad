// FIRST import (E5_THREAT_MODEL.md §2 H3, idea-1460 E5-R2): evaluating remoteRelayTransport reads a relay pairing
// #hostId=&pub=&relay=&code= into memory and strips it with history.replaceState before any app/UI module runs.
// It depends on nothing but @noble/curves. Keep it above every other import.
import { pairingFragment } from "./remoteRelayTransport";
import { diagStep } from "./diagOverlay"; // installs the Android error overlay before any other app module can throw
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import MockStation from "./MockStation";
import { mockArtifactFromSearch, mockProjectFromSearch } from "./mockStationLogic";
import { wireframeStation } from "./stations/wireframe";
import { wireframeProjectFromSearch, wireframeScreenFromSearch } from "./wireframeStationLogic";
import { RootErrorBoundary } from "./RootErrorBoundary";
import { start } from "./paseo";
import { startComposerQueueFlusher } from "./composerQueueWire";
import "./perfBoot";
import { loadUserName } from "./userName";
import { applyNewLookTab } from "./newLookTab";
import { activeHost, activeMeshnetHost, isRemote, readSession, relayPinFor } from "./remoteSession";
import { RemotePairScreen } from "./RemotePairScreen";
import { installRelayFetchShim, relaySessionErrorMessage, resumeRelaySession, type RelayShim, type RelayShimState } from "./relayFetchShim";
import type { RelayConnectResult } from "./remoteRelayConnect";
import { RelayPendingError } from "./remoteRelayTransport";
import { FiveLeads, SpriteSheet } from "./demo";
import "./styles.css";
import "./boring.css";
import "./boring-fonts.css";
import "./shellV2MockSkin.css";
// Loaded up front (after shellV2MockSkin.css) so Decide never flashes unstyled or shows fake window buttons on phones.
import "./boringDecideMock.css";
import "./mockStation.css";

// ?cast=1 shows the whole cast for art review; it needs no daemon.
// ?five-leads=1 shows the five project leads at sidebar size (no labels on the top row).
applyNewLookTab();
// Back/Forward too. Registered before React mounts: Chrome runs window's popstate listeners in the order they were added (capture does
// not jump the queue), and the station strip can listen before App does.
window.addEventListener("popstate", applyNewLookTab);
const q = new URLSearchParams(location.search);
const cast = q.has("cast");
const five = q.has("five-leads");
// ?mock[=<project>] opens the mock station (M3b1 seam; replaced by the tab-kind registry mount later).
const mock = q.has("mock");
// ?wireframe[=<project>][&screen=<id>] opens the Wireframe station body (@Dra U2 seam; deleted when D-6 registers the descriptor).
const wireframe = q.has("wireframe");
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

type Notice = { text: string; tone: "info" | "error" };
/** The stored notice: JSON {text, tone}; a plain string (older tab) reads as an error. */
function readNotice(): Notice {
  const raw = ss((s) => s.getItem(NOTICE_KEY)) ?? "";
  try {
    const n = JSON.parse(raw) as Partial<Notice>;
    if (n && typeof n.text === "string") return { text: n.text, tone: n.tone === "info" ? "info" : "error" };
  } catch {}
  return { text: raw, tone: "error" };
}
const relayLabel = (relayId: string): string => readSession()?.hosts.find((h) => h.relay?.hostId === relayId)?.label || "";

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
function leaveSession(notice: string, tone: Notice["tone"] = "error") {
  liveShim?.uninstall();
  liveShim = null;
  ss((s) => s.setItem(NO_RESUME_KEY, "1"));
  if (notice) ss((s) => s.setItem(NOTICE_KEY, JSON.stringify({ text: notice, tone })));
  location.reload();
}

function RemoteRoot() {
  const [resumeId] = useState(autoResumeRelayId);
  const [live, setLive] = useState<{ label: string } | null>(null);
  const [resuming, setResuming] = useState<string | null>(resumeId);
  const [notice, setNotice] = useState<Notice>(readNotice);
  const [link, setLink] = useState<RelayShimState>("live");
  const once = useRef(false);

  const begin = (r: RelayConnectResult) => {
    liveShim?.uninstall();
    liveShim = installRelayFetchShim({
      client: r.client,
      // Re-handshake against the STORED pin and re-authenticate with the stored token (never a link, never another key).
      reconnect: async () => (await resumeRelaySession(r.relayId)).client,
      // A rejected token is KEPT (UX R1 #8, lead decision) unless the PC said "invalid" (idea-1659: then it is dropped and
      // the pair screen asks for a new link); Connect and Forget both stay on the pair screen.
      onFatal: (e) => leaveSession(relaySessionErrorMessage(e, relayLabel(r.relayId), relayPinFor(r.relayId)?.endpoint)),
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
    setNotice({ text: "", tone: "error" });
    resumeRelaySession(relayId).then(begin, (e) => {
      setResuming(null);
      // UX R1 #7: still waiting for the phone's Approve is a normal step, not an error.
      setNotice({ text: relaySessionErrorMessage(e, relayLabel(relayId), relayPinFor(relayId)?.endpoint), tone: e instanceof RelayPendingError ? "info" : "error" });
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
  return <RemotePairScreen key={notice.text} onRelaySession={begin} onRelayConnect={connect} relayNotice={notice.text} relayNoticeTone={notice.tone} />;
}

// UX R1 #1: the pill never floats over app controls. It lives IN the app's own chrome, in the first slot that is on
// screen: the Normal station bar, the classic sidebar footer row, or the phone top bar (before
// the More button). One container node is moved between slots, so the React portal inside it stays mounted. Only
// while no slot exists yet (the app is still loading) does it float at the bottom-left, over nothing interactive.
const RELAY_PILL_SLOTS: ReadonlyArray<{ sel: string; place: "top" | "bottom"; before?: string }> = [
  { sel: '[data-testid="boring-station-relay"]', place: "top" },
  { sel: ".sidebar-footer-row", place: "bottom" },
  { sel: ".phone-bar", place: "top", before: ".phone-more" },
];

const shown = (el: Element): boolean => el.isConnected && el.getClientRects().length > 0;

/** The container node, parked in the first visible slot (re-checked on DOM changes and resize). */
function useRelayPillSlot(): HTMLElement {
  const [node] = useState(() => {
    const n = document.createElement("div");
    n.className = "relay-pill-slot";
    n.dataset.testid = "relay-pill-slot";
    return n;
  });
  useLayoutEffect(() => {
    let raf = 0;
    const place = () => {
      raf = 0;
      for (const s of RELAY_PILL_SLOTS) {
        const parent = [...document.querySelectorAll(s.sel)].find(shown);
        if (!parent) continue;
        const before = s.before ? parent.querySelector(`:scope > ${s.before}`) : null;
        if (node.parentElement !== parent || (before && node.nextElementSibling !== before)) parent.insertBefore(node, before);
        node.dataset.place = s.place;
        return;
      }
      if (node.parentElement !== document.body) document.body.appendChild(node);
      node.dataset.place = "float";
    };
    const soon = () => {
      if (!raf) raf = requestAnimationFrame(place);
    };
    place();
    const mo = new MutationObserver((recs) => {
      // Our own moves and the pill's re-renders are not layout news.
      if (recs.every((r) => node.contains(r.target) || [...r.addedNodes, ...r.removedNodes].every((n) => n === node))) return;
      soon();
    });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "hidden"] });
    addEventListener("resize", soon);
    return () => {
      mo.disconnect();
      removeEventListener("resize", soon);
      cancelAnimationFrame(raf);
      node.remove();
    };
  }, [node]);
  return node;
}

/** The relay session's only chrome over <App />: state, Switch PC, Disconnect. Collapsed to a small pill by default. */
function RelaySessionPill({ label, state }: { label: string; state: RelayShimState }) {
  const slot = useRelayPillSlot();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const up = state === "live";
  const text = up ? `Relay · ${label}` : `Reconnecting to ${label}…`;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        root.current?.querySelector<HTMLButtonElement>(".relay-pill-toggle")?.focus();
      }
    };
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown, true);
    };
  }, [open]);
  return createPortal(
    <div ref={root} className={`relay-pill${up ? "" : " down"}`} data-testid="relay-session-pill">
      {/* UX R1 #10: only the state text is announced, politely, not the whole pill with its buttons. */}
      <span className="relay-pill-sr" role="status" aria-live="polite">
        {up ? `Connected to ${label} over the encrypted relay` : `Reconnecting to ${label}`}
      </span>
      <button
        type="button"
        className="btn ghost small relay-pill-toggle"
        aria-expanded={open}
        aria-haspopup="true"
        aria-label={text}
        title={`End-to-end encrypted relay session with ${label}`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="relay-pill-dot" aria-hidden="true">
          {up ? "●" : "○"}
        </span>
        <span className="relay-pill-label">{text}</span>
      </button>
      {open && (
        <div className="relay-pill-menu" data-testid="relay-pill-menu">
          <div className="relay-pill-menu-head">{up ? `Connected to ${label}` : `Reconnecting to ${label}…`}</div>
          <button type="button" className="btn ghost small" data-testid="relay-switch" onClick={() => leaveSession("")}>
            Switch PC
          </button>
          <button type="button" className="btn ghost small" data-testid="relay-disconnect" onClick={() => leaveSession(`Disconnected from ${label}.`, "info")}>
            Disconnect
          </button>
        </div>
      )}
    </div>,
    slot,
  );
}

// Dev-only layout check (vite dev server, `?demo&relay-pill-preview`): the demo app with the pill in its slot, so the
// pill's box can be compared against .boring-footer-btn / .phone-tab in a real browser. Stripped from builds.
const pillPreview = import.meta.env.DEV && q.has("relay-pill-preview");

diagStep(remote ? "render RemoteRoot" : "render App");
createRoot(document.getElementById("root")!).render(
  <RootErrorBoundary>
    {pillPreview ? (
      <>
        <App />
        <RelaySessionPill label={q.get("relay-pill-preview") || "Home PC"} state={q.has("down") ? "reconnecting" : "live"} />
      </>
    ) : remote ? (
      <RemoteRoot />
    ) : mock ? (
      <MockStation project={mockProjectFromSearch(location.search)} artifactId={mockArtifactFromSearch(location.search) ?? undefined} />
    ) : wireframe ? (
      <div style={{ height: "100vh", display: "flex", flexDirection: "column" }}><wireframeStation.Body project={wireframeProjectFromSearch(location.search)} screenId={wireframeScreenFromSearch(location.search)} /></div>
    ) : five ? (
      <FiveLeads />
    ) : cast ? (
      <SpriteSheet />
    ) : (
      <App />
    )}
  </RootErrorBoundary>,
);
