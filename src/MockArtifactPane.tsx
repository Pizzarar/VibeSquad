// @Dra M3a: props-driven pane for a mock artifact. No server calls here; the host wires the callbacks (M3b).
import { useEffect, useRef, useState } from "react";
import { focusOneChat } from "./prefillOverlordChat";
import { armRiffChip, clearRiffChip, makeRiffChip, oneChatOnScreen, riffChipLabel } from "./mockRiffChip";
import { oneChatFoldOn, type OneChatChip } from "./oneChatPrefill";
import MockFrame from "./MockFrame";
import { formatCapturedAt, isOutsideVersion, previousVersion, resolveSelected, type MockVersion, type UiPackScreen } from "./mockArtifactView";

export type MockArtifactPaneProps = {
  versions: MockVersion[];
  selectedVersion: number | null;
  busy?: boolean;
  error?: string | null;
  /** Seed the riff box (tests / restored drafts). */
  initialRiff?: string;
  screens?: readonly UiPackScreen[];
  screensLoading?: boolean;
  screensError?: string | null;
  onPickScreen?: (screenEntryId: string) => void;
  onCreate: (spec: string) => void;
  onRiff: (instruction: string) => void;
  onPin: (version: number) => void;
  onSelect: (version: number) => void;
  /** @Dra seat fix H2: may the selected version's scripts run? (default false: fail closed) false shows a script-less preview and a "Run it" button. */
  scriptsAllowed?: boolean;
  onRunScripts?: (version: number) => void;
};

export default function MockArtifactPane({ versions, selectedVersion, busy = false, error, initialRiff = "", screens = [], screensLoading = false, screensError = null, onPickScreen, onCreate, onRiff, onPin, onSelect, scriptsAllowed = false, onRunScripts }: MockArtifactPaneProps) {
  const [spec, setSpec] = useState("");
  const [riff, setRiff] = useState(initialRiff);
  const current = resolveSelected(versions, selectedVersion);
  const [chatOn, setChatOn] = useState(oneChatOnScreen);
  const riffRef = useRef(onRiff);
  riffRef.current = onRiff;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const chipRef = useRef<OneChatChip | null>(null);
  const folded = chatOn && oneChatFoldOn("f7");
  const chipLabel = current ? riffChipLabel(current.title, current.version) : "";
  // Live: a One Chat that mounts, unmounts or is minimized later flips the fold; losing the composer un-arms our chip.
  useEffect(() => {
    const check = () => { const on = oneChatOnScreen(); setChatOn(on); if (!on) { clearRiffChip(chipRef.current); chipRef.current = null; } };
    check();
    if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
    let raf = 0;
    const mo = new MutationObserver(() => { if (raf) return; raf = requestAnimationFrame(() => { raf = 0; check(); }); });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-minimized"] });
    return () => { mo.disconnect(); if (raf) cancelAnimationFrame(raf); };
  }, []);
  // Only this pane's own chip (by identity) is cleared on the way out.
  useEffect(() => () => { clearRiffChip(chipRef.current); chipRef.current = null; }, []);
  const armRiff = () => {
    // The chip owns the route: the typed text goes to the same onRiff the old box used.
    const chip = armRiffChip(makeRiffChip(chipLabel, () => busyRef.current, t => riffRef.current(t)));
    if (!chip) { setChatOn(false); return; }
    chipRef.current = chip;
    focusOneChat();
  };
  const prev = current ? previousVersion(versions, current.version) : null;
  const outside = isOutsideVersion(current);

  if (!current) {
    return (
      <div className="mock-artifact-pane" data-testid="mock-pane-empty">
        <div className="mock-start-split">
          <section className="mock-start-screens" data-testid="mock-screen-picker" aria-label="Start from a real screen">
            <h3 className="mock-start-heading">Start from a real screen</h3>
            {screensLoading ? (
              <div className="mock-screens-empty" data-testid="mock-screens-loading">Loading captured screens...</div>
            ) : screensError ? (
              <div className="mock-screens-empty" role="alert" data-testid="mock-screens-error">{screensError}</div>
            ) : screens.length === 0 ? (
              <div className="mock-screens-empty" data-testid="mock-screens-empty">
                <p>No screens are captured yet.</p>
                <p className="mock-screens-hint">Run <code>node scripts/capture-ui-pack.mjs</code> to capture the app&apos;s screens.</p>
              </div>
            ) : (
              <div className="mock-screen-grid" data-testid="mock-screen-grid">
                {screens.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className="mock-screen-card"
                    data-testid={`mock-screen-${s.id}`}
                    disabled={busy}
                    onClick={() => onPickScreen?.(s.id)}
                  >
                    <img className="mock-screen-thumb" src={s.pngUrl} alt={`${s.name} (${s.theme})`} loading="lazy" />
                    <div className="mock-screen-meta">
                      <span className="mock-screen-name">{s.name}</span>
                      <span className="mock-screen-sub">
                        <span className="mock-screen-theme" data-theme-kind={s.theme}>{s.theme === "dark" ? "Dark" : "Light"}</span>
                        <span className="mock-screen-time">{formatCapturedAt(s.capturedAt)}</span>
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </section>
          <section className="mock-start-paste" data-testid="mock-paste-section" aria-label="Paste a design">
            <h3 className="mock-start-heading">Paste a design</h3>
            <textarea data-testid="mock-spec-input" aria-label="Paste a spec" placeholder="Paste HTML or describe what to build" value={spec} onChange={e => setSpec(e.target.value)} />
            <button type="button" data-testid="mock-create" disabled={busy || !spec.trim()} onClick={() => onCreate(spec)}>Start</button>
          </section>
        </div>
        {error ? <div role="alert" data-testid="mock-error">{error}</div> : null}
      </div>
    );
  }
  const send = () => { const t = riff.trim(); if (!t || busy) return; onRiff(t); setRiff(""); };
  return (
    <div className="mock-artifact-pane" data-testid="mock-pane">
      <div className="mock-artifact-bar">
        <select data-testid="mock-version-picker" aria-label="Version" value={current.version} onChange={e => onSelect(Number(e.target.value))}>
          {versions.map(v => <option key={v.version} value={v.version}>{`v${v.version}`}</option>)}
        </select>
        {outside ? <span className="mock-artifact-origin" data-testid="mock-origin-label">From outside</span> : null}
        <button type="button" data-testid="mock-undo" disabled={prev === null} onClick={() => prev !== null && onSelect(prev)}>Undo</button>
        <button type="button" data-testid="mock-pin" disabled={busy} onClick={() => onPin(current.version)}>Pin as layout spec</button>
      </div>
      {!scriptsAllowed ? (
        <div className="mock-artifact-inert" role="status" data-testid="mock-scripts-off">
          <span>
            {outside
              ? `From outside v${current.version}: preview without scripts.`
              : current.createdBy === "snapshot"
                ? `Snapshot v${current.version}: preview without scripts.`
                : `Model-written v${current.version}: preview without scripts.`}
          </span>
          {onRunScripts ? <button type="button" data-testid="mock-run-scripts" onClick={() => onRunScripts(current.version)}>Run it</button> : null}
        </div>
      ) : null}
      <MockFrame html={current.html ?? ""} title={current.title ?? `Mock v${current.version}`} className="mock-artifact-frame" scripts={scriptsAllowed} />
      {error ? <div role="alert" data-testid="mock-error">{error}</div> : null}
      {folded ? (
        <div className="mock-artifact-riff" data-testid="mock-riff-folded">
          <button type="button" data-testid="mock-riff-arm" disabled={busy} onClick={armRiff}>Riff in One Chat</button>
        </div>
      ) : (
      <div className="mock-artifact-riff">
        <textarea data-testid="mock-riff-input" aria-label="Riff" placeholder="Riff: what should change?" value={riff} onChange={e => setRiff(e.target.value)} />
        <button type="button" data-testid="mock-riff-send" disabled={busy || !riff.trim()} onClick={send}>Send</button>
      </div>
      )}
    </div>
  );
}
