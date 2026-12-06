// Android APK pairing (PLAN_ANDROID_MESHNET.md A1): server address + 6-digit code, a pasted pairing link, a QR scan
// or a vibesquad://pair deep link. All of them end in the same step the paired-PC browser takes: open
// https://<host>/pair?code=… so the server sets the vs_device cookie and serves its own UI.
// E5 §7 item 8: a RELAY link (`vibesquad://pair#hostId=&pub=&relay=&code=`) instead pairs inside the E2EE relay channel
// (remoteRelayConnect.ts): pinned host key, stored token, one hosts[] entry per PC. E5-R2 (idea-1460): when the caller
// passes `onRelaySession` (src/main.tsx RemoteRoot), a live relay pairing hands the open session over and <App /> runs
// over the E2EE channel; saved relay pins get a "Connect … over relay" button (`onRelayConnect`, stored pin + token only).
// Without those props the screen only pairs and reports. LAN/Meshnet still opens the PC's own UI, unchanged.
// UX R1 (idea-1460): a relay link opens a short "Pair this browser with your PC" screen (the network form stays one
// ghost link away); a device-minted (pending) code waits for the phone's Approve by itself (awaitRelayApproval, bounded
// by the ticket TTL) and then hands the session over; "waiting" and "disconnected" notes are neutral, not red errors.
import { useCallback, useEffect, useRef, useState } from "react";
import { pairingFragment, type PairingFragment } from "./remoteRelayTransport"; // first: strips a #fragment from the URL before anything else runs
import { connectWithRelayLink, parseRelayPairingLink, type RelayConnectResult } from "./remoteRelayConnect";
import { awaitRelayApproval, RelayApprovalTimeoutError, relaySessionErrorMessage, thisDevice } from "./relayFetchShim";
import {
  activeHost,
  activeMeshnetHost,
  fetchHostId,
  forgetHost,
  mapRemoteError,
  normalizeCode,
  normalizeFp,
  normalizeHost,
  pairRedeemUrl,
  parsePairInput,
  readSession,
  relayHostFor,
  remoteError,
  saveSession,
  serverUrl,
  setSessionHostId,
  type RemoteError,
} from "./remoteSession";
import { diagStep } from "./diagOverlay";
import { createTrustClient, nativeTrust, type TrustClient } from "./vsTrust";

const PROBE_MS = 5000;

// Set before opening the server's UI: coming back (Android Back) shows the form with Forget instead of reopening again.
const OPENED_KEY = "vs.remote.opened";

// Inside the APK the WebView cannot verify the PC's own VS CA, so pinning and reachability go through the native bridge
// (src-tauri/android/VsTrust.kt). Null in a plain browser, where the user has installed the CA instead.
let trustClient: TrustClient | null | undefined;
function trust(): TrustClient | null {
  if (trustClient === undefined) {
    const n = nativeTrust();
    trustClient = n ? createTrustClient(n) : null;
  }
  return trustClient;
}

/** Reachability only (up vs down). Native: TLS validated against the pinned CA. Browser: a no-cors fetch, which proves nothing about the host. */
async function probe(host: string): Promise<void> {
  const t = trust();
  if (t) return t.probe(host);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), PROBE_MS);
  try {
    await fetch(`https://${host}/api/health`, { mode: "no-cors", cache: "no-store", signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function onDeepLink(handler: (urls: string[]) => void): Promise<() => void> {
  if (!(globalThis as any).__TAURI_INTERNALS__) return () => {};
  try {
    const dl = await import("@tauri-apps/plugin-deep-link");
    const current = await dl.getCurrent().catch(() => null);
    if (current?.length) handler(current);
    return await dl.onOpenUrl(handler);
  } catch {
    return () => {};
  }
}

function openServer(host: string): void {
  try {
    sessionStorage.setItem(OPENED_KEY, "1");
  } catch {
    /* no sessionStorage: Back just reopens */
  }
  location.href = serverUrl(host, location.origin);
}

export type RemotePairScreenProps = {
  /** E5-R2: a live (non-pending) relay pairing is handed over open instead of closed; the caller runs the session. */
  onRelaySession?: (r: RelayConnectResult) => void;
  /** E5-R2: reconnect to a saved relay PC by its relay id (the caller resumes from the stored pin + token). */
  onRelayConnect?: (relayId: string) => void;
  /** E5-R2: why the last relay session ended (shown once). */
  relayNotice?: string;
  /** UX R1 #7: "info" (Disconnected, waiting for approval) shows as a neutral note; "error" (default) as the red alert. */
  relayNoticeTone?: "info" | "error";
};

// A browser tab served by the relay host names itself so the PC's device list tells it apart from the APK.
const relayDeviceName = (): string | undefined => ((globalThis as any).__TAURI_INTERNALS__ ? undefined : "VibeSquad Browser");

const cap = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);

export function RemotePairScreen({ onRelaySession, onRelayConnect, relayNotice, relayNoticeTone = "error" }: RemotePairScreenProps = {}) {
  // v:3 session (E4a): one active host out of hosts[]; the screen only ever shows the active one, and no switcher
  // chrome exists while hosts.length <= 1 (the switcher rule in remoteSession.ts says no). A second host arrives with E5.
  const session = readSession();
  const savedHost = activeMeshnetHost(session);
  const saved = savedHost ? { host: savedHost } : null;
  // A relay-only pairing (no address) still needs a way out (R1 L2): Forget by its relay id.
  const relayOnly = !saved ? activeHost(session) : null;
  const [host, setHost] = useState(saved?.host ?? "");
  const [code, setCode] = useState("");
  const [fp, setFp] = useState("");
  const [link, setLink] = useState("");
  const [error, setError] = useState<RemoteError | null>(() => (relayNotice && relayNoticeTone !== "info" ? remoteError("unknown", relayNotice) : null));
  const [fromLink, setFromLink] = useState(false);
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  // A relay link waiting for the user's Pair press (a web client gets it from the URL fragment, captured at load).
  const [relayLink, setRelayLink] = useState<PairingFragment | null>(() => pairingFragment);
  const [relayDone, setRelayDone] = useState(() => (relayNotice && relayNoticeTone === "info" ? relayNotice : ""));
  // A pending (device-minted) code: the browser checks for the phone's Approve by itself until the ticket TTL.
  const [waiting, setWaiting] = useState("");
  // UX R2 #3: the folded network form (below). Every hook sits above the early returns (reopening, relay link): a hook
  // after a conditional return changes the hook count between renders and React throws (Tier A R1 High).
  const [showNet, setShowNet] = useState(false);
  const approvalRef = useRef<AbortController | null>(null);
  useEffect(() => () => approvalRef.current?.abort(), []);
  const onRelaySessionRef = useRef(onRelaySession);
  onRelaySessionRef.current = onRelaySession;
  // Saved PCs this device can reach over the relay with what it stored (a token, or a ticket awaiting approval).
  const relayHosts = onRelayConnect ? (session?.hosts ?? []).filter((h) => h.relay && (h.relay.token || h.relay.pendingToken)) : [];
  // A saved server reopens on launch unless the user came here to re-pair.
  const [reopening, setReopening] = useState(() => {
    let cameBack = false;
    try {
      cameBack = Boolean(sessionStorage.getItem(OPENED_KEY));
      sessionStorage.removeItem(OPENED_KEY);
    } catch {
      /* no sessionStorage */
    }
    return Boolean(saved) && !cameBack && !pairingFragment;
  });

  const pairWith = useCallback(async (h: string, c: string, f: string) => {
    const hostN = normalizeHost(h);
    const codeN = normalizeCode(c);
    const fpN = normalizeFp(f);
    if (!hostN || !codeN) {
      setError(remoteError("bad-input"));
      return;
    }
    const t = trust();
    if (t && !fpN) {
      setError(remoteError("bad-input", "Scan the QR code, or also enter the CA fingerprint shown in Pair a device on your PC (at least the first 8 pairs)."));
      return;
    }
    setBusy(true);
    setError(null);
    let pinnedFp = fpN ?? "";
    try {
      // Native: fetching + pinning the CA is also the reachability check. Only the CA matching the fingerprint is trusted, for this host only.
      if (t) pinnedFp = (await t.pin(hostN, fpN!)) || pinnedFp;
      else await probe(hostN);
    } catch (e) {
      setError(/fingerprint/i.test(String((e as Error)?.message)) ? remoteError("unknown", (e as Error).message) : mapRemoteError(e));
      setBusy(false);
      return;
    }
    // The PC opens its own UI right after redeeming (no trip back here), so remember the host now. A rejected code leaves
    // a stale session that the next launch drops: the reopen probe checks the PC still recognizes this phone.
    // The host id (E4a) is best effort here: the status route answers unpaired callers, but a plain browser without
    // CORS gets "" and fills it in on a later reconnect.
    diagStep(`pinned ${hostN}; saving session`);
    saveSession(hostN, undefined, undefined, await fetchHostId(hostN), pinnedFp);
    // Android Back from the PC's UI should land on this form (with Forget), not bounce straight back to the PC.
    try {
      sessionStorage.setItem(OPENED_KEY, "1");
    } catch {
      /* no sessionStorage */
    }
    diagStep("leaving for /pair (redeem)");
    // Best effort: persist cookies now, but never hold the navigation more than ~500ms.
    // Shared client only: a second one would overwrite native.onmessage.
    await Promise.race([trust()?.flush().catch(() => {}), new Promise((r) => setTimeout(r, 500))]);
    location.href = pairRedeemUrl(hostN, codeN, undefined, location.origin);
  }, []);

  // E5: a relay link pairs inside the E2EE channel. Nothing is stored before the pinned handshake and the PC's redeem
  // succeeded; a known PC's key always wins over the link's (RelayPinMismatchError), and a known PC's relay endpoint
  // moves only after a plain yes/no (X1 wire L2; Cancel keeps the current relay and still pairs through it).
  const pairRelay = useCallback(async (f: PairingFragment) => {
    setBusy(true);
    setError(null);
    setRelayDone("");
    const knownPc = relayHostFor(f.hostId)?.label ?? "";
    try {
      const r = await connectWithRelayLink(f, {
        deviceName: relayDeviceName(),
        confirmRepoint: ({ label, from, to }) =>
          window.confirm(
            `This link moves ${label} to a different relay:\n${to}\n\nIt is currently reached through:\n${from}\n\nSwitch to the new relay? Only answer OK if you set up ${safeRelayHost(to)} yourself. Cancel keeps the current one.`,
          ),
      });
      const hand = onRelaySessionRef.current;
      if (!r.pending && hand) {
        hand(r); // E5-R2: the caller owns the open, authenticated session from here
        return;
      }
      // The name the "Connect to …" button below uses for this PC (the stored label, set by the pairing just now).
      const button = relayHostFor(f.hostId)?.label || knownPc || "your PC";
      if (r.pending && hand) {
        // UX R1 #3 (lead decision): keep the pending client and check for the Approve by itself, bounded by the ticket TTL.
        const ctl = new AbortController();
        approvalRef.current = ctl;
        setWaiting(
          `Code accepted. Now approve ${thisDevice()} on your phone (the one that made the code). ${cap(thisDevice())} checks every few seconds and opens ${knownPc || "your PC"} by itself once you approve. It waits up to a minute.`,
        );
        try {
          const live = await awaitRelayApproval(r, { signal: ctl.signal });
          if (!ctl.signal.aborted) {
            hand(live);
            return;
          }
          live.client.close();
          setRelayDone(`Stopped waiting. If you approve ${thisDevice()} on your phone within the minute, press Connect to ${button} below.`);
        } catch (e) {
          if (ctl.signal.aborted) setRelayDone(`Stopped waiting. If you approve ${thisDevice()} on your phone within the minute, press Connect to ${button} below.`);
          else if (e instanceof RelayApprovalTimeoutError)
            setRelayDone(`${e.message} If you approved it on your phone, press Connect to ${button} below; otherwise make a new code on your phone and open the new link.`);
          else setError(remoteError("unknown", relaySessionErrorMessage(e, knownPc, f.relay)));
        } finally {
          if (approvalRef.current === ctl) approvalRef.current = null;
          setWaiting("");
        }
        setRelayLink(null);
        setFromLink(false);
        return;
      }
      r.client.close(); // no session runner (pairs and reports): the pin and token are stored
      setRelayDone(
        r.pending
          ? `Code accepted. Approve ${thisDevice()} on the phone that made the code, then press Connect to ${button}.`
          : `Paired over the relay with ${button}${r.repointed ? " (relay endpoint updated)" : ""}.`,
      );
      setRelayLink(null);
      setFromLink(false);
    } catch (e) {
      setError(remoteError("unknown", relaySessionErrorMessage(e, knownPc, f.relay)));
    } finally {
      setBusy(false);
    }
  }, []);

  const apply = useCallback(
    (text: string, fromExternal = false) => {
      const rf = parseRelayPairingLink(text);
      if (rf) {
        setRelayLink(rf);
        setRelayDone("");
        setLink("");
        setError(null);
        setFromLink(fromExternal);
        return;
      }
      const p = parsePairInput(text);
      if (!p) {
        setError(remoteError("bad-input", "That isn't a VibeSquad pairing link, address or code."));
        return;
      }
      if (p.host) setHost(p.host);
      if (p.code) setCode(p.code);
      if (p.fp) setFp(p.fp);
      setLink("");
      setError(null);
      // Scans, links and deep links only fill the form; the user presses Pair after checking the address.
      setFromLink(fromExternal);
    },
    [],
  );

  const onReopenError = (e: unknown, h: string) => {
    // The PC answers but no longer knows this phone: drop the stale session instead of reopening into a 401 page.
    if (/unpaired/i.test(String((e as Error)?.message))) {
      void trust()?.forget(h).catch(() => {});
      forgetHost(h);
      setError(remoteError("unknown", "Your PC no longer recognizes this phone. Pair again with a new code."));
    } else setError(mapRemoteError(e));
  };

  // Manual retry for the saved PC (offline at launch, Back from the PC's UI, a transient auth error).
  const reconnect = (h: string) => {
    setBusy(true);
    setError(null);
    probe(h).then(
      () => openServer(h),
      (e) => {
        onReopenError(e, h);
        setBusy(false);
      },
    );
  };

  // Reopen the saved server. A dead one drops back to this form (with Forget) instead of a blank page.
  useEffect(() => {
    if (!saved || !reopening) return;
    let live = true;
    probe(saved.host).then(
      async () => {
        if (!live) return;
        // Fill in the PC's host id when the v:2 upgrade left it empty (never holds the open longer than the fetch timeout).
        if (session && !session.activeHostId) setSessionHostId(saved.host, await fetchHostId(saved.host));
        if (live) openServer(saved.host);
      },
      (e) => {
        if (!live) return;
        onReopenError(e, saved.host);
        setReopening(false);
      },
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const applyRef = useRef(apply);
  applyRef.current = apply;
  useEffect(() => {
    let off = () => {};
    let gone = false;
    void onDeepLink((urls) => urls[0] && (setReopening(false), applyRef.current(urls[0], true))).then((u) => (gone ? u() : (off = u)));
    return () => {
      gone = true;
      off();
    };
  }, []);

  if (reopening && saved) {
    return (
      <div className="remote-pair" data-testid="remote-pair">
        <div className="remote-pair-card">
          <h1 className="remote-pair-title">Connecting to {saved.host}…</h1>
          <button type="button" className="btn ghost remote-pair-forget" onClick={() => setReopening(false)}>
            Pair a different PC
          </button>
          <button
            type="button"
            className="btn ghost remote-pair-forget"
            data-testid="forget-pc"
            onClick={() => {
              void trust()?.forget(saved.host).catch(() => {});
              forgetHost(saved.host);
              setReopening(false);
            }}
          >
            Forget {saved.host}
          </button>
        </div>
      </div>
    );
  }

  // UX R1 #2: a relay link (always the case on the https computer link) gets a short screen with one action; the
  // network form (QR, address, code, CA fingerprint) is one ghost link away.
  if (relayLink) {
    const knownPc = relayHostFor(relayLink.hostId)?.label ?? "";
    const digits = relayLink.code && /^\d{6}$/.test(relayLink.code) ? `${relayLink.code.slice(0, 3)} ${relayLink.code.slice(3)}` : "";
    return (
      <div className="remote-pair" data-testid="remote-pair">
        <form
          className="remote-pair-card"
          data-testid="relay-pair-short"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy) void pairRelay(relayLink);
          }}
        >
          <h1 className="remote-pair-title">Pair {thisDevice()} with your PC</h1>
          <p className="remote-pair-help remote-pair-relay" data-testid="relay-confirm">
            <span>
              {digits ? (
                <>
                  Code <b>{digits}</b>
                </>
              ) : (
                <>A pairing link</>
              )}
              {knownPc ? (
                <>
                  {" "}
                  for <b>{knownPc}</b>
                </>
              ) : null}
              , via <b>{safeRelayHost(relayLink.relay)}</b>. Only continue if you made this code yourself just now.
            </span>
          </p>
          {waiting && (
            <div className="remote-pair-help remote-pair-relay-done" role="status" data-testid="relay-waiting">
              <span>{waiting}</span>
              <button type="button" className="btn ghost small remote-pair-relay-drop" data-testid="relay-waiting-cancel" onClick={() => approvalRef.current?.abort()}>
                Stop waiting
              </button>
            </div>
          )}
          {relayDone && (
            <div className="remote-pair-help remote-pair-relay-done" role="status" data-testid="relay-done">
              {relayDone}
            </div>
          )}
          {error && (
            <div className="remote-pair-error" role="alert" data-testid="pair-error">
              {error.message}
            </div>
          )}
          {!waiting && (
            <button type="submit" className="btn ok remote-pair-go" disabled={busy} data-testid="pair-go">
              {busy ? "Connecting…" : `Pair ${thisDevice()}`}
            </button>
          )}
          {!waiting && (
            <button
              type="button"
              className="btn ghost small remote-pair-alt"
              data-testid="relay-use-network"
              disabled={busy}
              onClick={() => {
                setRelayLink(null);
                setError(null);
              }}
            >
              Use a network address instead
            </button>
          )}
        </form>
      </div>
    );
  }

  // UX R1 #7: with saved relay PCs and an empty form, Connect is the primary action and Pair steps back to ghost.
  const formEmpty = !host.trim() && !code.trim() && !fp.trim() && !link.trim();
  const connectFirst = relayHosts.length > 0 && formEmpty;
  // Each saved relay PC gets its own Connect + Forget (UX R2 #2): Forget only ever removes the PC it sits beside.
  const connectButtons = relayHosts.map((h) => (
    <div key={h.relay!.hostId} className="remote-pair-pc">
      <button type="button" className="btn ok remote-pair-go" data-testid="relay-connect-pc" disabled={busy} onClick={() => onRelayConnect!(h.relay!.hostId)}>
        Connect to {h.label} over relay
      </button>
      <button
        type="button"
        className="btn ghost remote-pair-forget"
        data-testid="forget-relay-pc"
        onClick={() => {
          forgetHost(h.relay!.hostId || h.hostId);
          location.reload();
        }}
      >
        Forget {h.label} (relay)
      </button>
    </div>
  ));
  const messages = (
    <>
      {relayDone && (
        <div className="remote-pair-help remote-pair-relay-done" role="status" data-testid="relay-done">
          {relayDone}
        </div>
      )}
      {error && (
        <div className="remote-pair-error" role="alert" data-testid="pair-error">
          {error.message}
        </div>
      )}
    </>
  );
  // UX R2 #3: a returning browser sees Connect, the message and Forget first; the network form is folded away.
  const folded = connectFirst && !showNet;
  return (
    <div className="remote-pair" data-testid="remote-pair">
      <form
        className="remote-pair-card"
        onSubmit={(e) => {
          e.preventDefault();
          if (link.trim()) apply(link);
          else void pairWith(host, code, fp);
        }}
      >
        <h1 className="remote-pair-title">Pair with your PC</h1>
        <p className="remote-pair-help">
          On the PC open <b>Pair a device</b>, then scan its QR code, or enter the address and 6-digit code. Works on the same Wi-Fi or over
          NordVPN Meshnet.
        </p>
        {connectFirst && connectButtons}
        {connectFirst && messages}
        {folded && (
          <button type="button" className="btn ghost small remote-pair-alt" data-testid="relay-show-network" onClick={() => setShowNet(true)}>
            Use a network address instead
          </button>
        )}
        <div className="remote-pair-net" hidden={folded}>
        <button type="button" className={`btn ${connectFirst ? "ghost" : "ok"} remote-pair-go`} data-testid="scan-qr" onClick={() => setScanning(true)}>
          Scan QR code
        </button>
        {scanning && (
          <QrScanner
            onResult={(text) => {
              setScanning(false);
              apply(text, true);
            }}
            onClose={() => setScanning(false)}
            onError={(m) => {
              setScanning(false);
              setError(remoteError("unknown", m));
            }}
          />
        )}
        <label className="remote-pair-field">
          <span>Server address</span>
          <input
            data-testid="pair-host"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            placeholder="192.168.1.20:4180 or pc.example:4180"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            inputMode="url"
          />
        </label>
        <label className="remote-pair-field">
          <span>6-digit code</span>
          <input
            data-testid="pair-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="123456"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={7}
          />
        </label>
        <label className="remote-pair-field">
          <span>
            CA fingerprint <em>(filled by the QR code; otherwise copy it from Pair a device)</em>
          </span>
          <input
            data-testid="pair-fp"
            value={fp}
            onChange={(e) => setFp(e.target.value)}
            placeholder="AB:CD:EF:01:23:45:67:89"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </label>
        <label className="remote-pair-field">
          <span>
            or paste the pairing link <em>(optional)</em>
          </span>
          <textarea
            data-testid="pair-link"
            value={link}
            onChange={(e) => setLink(e.target.value)}
            placeholder="https://192.168.1.20:4180/pair?code=123456"
            rows={2}
            spellCheck={false}
          />
        </label>
        {fromLink && host && (
          <div className="remote-pair-help" data-testid="pair-confirm">
            A link filled in <b>{host}</b>. Only press Pair if that is your PC.
          </div>
        )}
        {!connectFirst && messages}
        <button type="submit" className={`btn ${connectFirst ? "ghost" : "ok"} remote-pair-go`} disabled={busy} data-testid="pair-go">
          {busy ? "Connecting…" : "Pair"}
        </button>
        </div>
        {!connectFirst && connectButtons}
        {saved && (
          <button type="button" className="btn ok remote-pair-go" data-testid="reconnect-pc" disabled={busy} onClick={() => reconnect(saved.host)}>
            Reconnect to {saved.host}
          </button>
        )}
        {saved && (
          <button
            type="button"
            className="btn ghost remote-pair-forget"
            onClick={() => {
              void trust()?.forget(saved.host).catch(() => {});
              forgetHost(saved.host);
              location.reload();
            }}
          >
            Forget {saved.host}
          </button>
        )}
        {relayOnly && !relayHosts.some((h) => h.hostId === relayOnly.hostId) && (
          <button
            type="button"
            className="btn ghost remote-pair-forget"
            data-testid="forget-relay-pc"
            onClick={() => {
              forgetHost(relayOnly.relay?.hostId || relayOnly.hostId);
              location.reload();
            }}
          >
            Forget {relayOnly.label} (relay)
          </button>
        )}
      </form>
    </div>
  );
}

function safeRelayHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return endpoint;
  }
}

/** Camera QR scan: getUserMedia frames decoded by jsQR (lazy-loaded). Needs the CAMERA permission in the APK manifest. */
function QrScanner({ onResult, onClose, onError }: { onResult: (text: string) => void; onClose: () => void; onError: (msg: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const cb = useRef({ onResult, onError });
  cb.current = { onResult, onError };

  useEffect(() => {
    let stop = false;
    let stream: MediaStream | null = null;
    let raf = 0;
    (async () => {
      try {
        const { default: jsQR } = await import("jsqr");
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
        if (stop) return stream.getTracks().forEach((t) => t.stop());
        const v = video.current!;
        v.srcObject = stream;
        await v.play();
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
        const tick = () => {
          if (stop) return;
          if (v.readyState >= 2 && v.videoWidth) {
            canvas.width = v.videoWidth;
            canvas.height = v.videoHeight;
            ctx.drawImage(v, 0, 0);
            const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const hit = jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
            if (hit?.data && (parsePairInput(hit.data) || parseRelayPairingLink(hit.data))) return cb.current.onResult(hit.data);
          }
          raf = requestAnimationFrame(tick);
        };
        tick();
      } catch (e) {
        if (!stop) cb.current.onError(`Couldn't open the camera (${(e as Error)?.message || "permission denied"}). Enter the address and code instead.`);
      }
    })();
    return () => {
      stop = true;
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  return (
    <div data-testid="qr-scanner" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <video ref={video} playsInline muted style={{ width: "100%", background: "#000", borderRadius: 4 }} />
      <button type="button" className="btn ghost small" onClick={onClose}>
        Cancel scan
      </button>
    </div>
  );
}
