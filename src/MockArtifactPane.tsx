// @Dra M3a: props-driven pane for a mock artifact. No server calls here; the host wires the callbacks (M3b).
import { useEffect, useRef, useState } from "react";
import { focusOneChat } from "./prefillOverlordChat";
import { openOneChat } from "./openOneChat";
import { armRiffChip, clearRiffChip, makeRiffChip, oneChatOnScreen, riffChipLabel } from "./mockRiffChip";
import { getOneChatArmed, oneChatFoldOn, type OneChatChip } from "./oneChatPrefill";
import MockFrame from "./MockFrame";
import {
  formatCapturedAt,
  isOutsideVersion,
  looksLikeFullPage,
  previousVersion,
  resolveSelected,
  type MockVersion,
  type UiPackScreen,
} from "./mockArtifactView";

const CAPTURED_WIDTH = 1440;
const CAPTURED_HEIGHT = 900;

export type MockArtifactPaneProps = {
  versions: MockVersion[];
  selectedVersion: number | null;
  busy?: boolean;
  error?: string | null;
  missingLink?: boolean;
  onClearMissingLink?: () => void;
  active?: boolean;
  screens?: readonly UiPackScreen[];
  screensLoading?: boolean;
  screensError?: string | null;
  currentArtifactId?: string | null;
  mockHistory?: readonly string[];
  onSelectHistoryMock?: (artifactId: string) => void;
  pendingCapture?: { screenEntryId: string; name: string; theme: "dark" | "light" } | null;
  onStartFreshCapture?: (screenEntryId: string) => void;
  onDismissPendingCapture?: () => void;
  onPickScreen?: (screenEntryId: string) => void;
  onCreate: (spec: string) => void;
  onRiff: (instruction: string) => void;
  onPin: (version: number) => void;
  onSelect: (version: number) => void;
  /** @Dra seat fix H2: may the selected version's scripts run? (default false: fail closed) false shows a script-less preview and a "Run scripts" button. */
  scriptsAllowed?: boolean;
  onRunScripts?: (version: number) => void;
  onPauseScripts?: (version: number) => void;
};

type RiffChipOptions = {
  active: boolean;
  current: MockVersion | null;
  currentArtifactId: string | null;
  busy: boolean;
  chipLabel: string;
  onRiff: (instruction: string) => void;
};

/** Arms this pane's riff chip in the One Chat and drops it when the pane, version or composer goes away. */
export function useRiffChip({ active, current, currentArtifactId, busy, chipLabel, onRiff }: RiffChipOptions) {
  const [chatOn, setChatOn] = useState(oneChatOnScreen);
  const [chatHint, setChatHint] = useState<string | null>(null);
  const riffRef = useRef(onRiff);
  riffRef.current = onRiff;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const chipRef = useRef<OneChatChip | null>(null);
  const folded = chatOn && oneChatFoldOn("f7");

  // Live: a One Chat that mounts, unmounts or is minimized later flips the fold; losing the composer or leaving this screen un-arms our chip.
  useEffect(() => {
    if (!active || !current) {
      clearRiffChip(chipRef.current);
      chipRef.current = null;
      return;
    }
    const check = () => {
      const on = oneChatOnScreen();
      setChatOn(on);
      if (on) setChatHint(null);
      if (!on) { clearRiffChip(chipRef.current); chipRef.current = null; }
    };
    check();
    if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
    let raf = 0;
    const mo = new MutationObserver(() => { if (raf) return; raf = requestAnimationFrame(() => { raf = 0; check(); }); });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-minimized"] });
    return () => {
      mo.disconnect();
      if (raf) cancelAnimationFrame(raf);
      clearRiffChip(chipRef.current);
      chipRef.current = null;
    };
  }, [active, currentArtifactId, current?.version]);

  // Only this pane's own chip (by identity) is cleared on the way out.
  useEffect(() => () => { clearRiffChip(chipRef.current); chipRef.current = null; }, []);

  /** After a change made from chat: keep the next message pointed at the mock, unless the owner is already writing something else or another chip is waiting. */
  const keepRiffing = () => {
    const box = document.querySelector<HTMLTextAreaElement>("#shell-v2-overlord-chat .composer textarea");
    if (!oneChatFoldOn("f7") || !box || box.value.trim() || getOneChatArmed().chip || getOneChatArmed().recipient) return;
    chipRef.current = armRiffChip(makeRiffChip(chipLabel, () => busyRef.current, t => riffRef.current(t)));
  };

  const armRiff = () => {
    const chip = armRiffChip(makeRiffChip(chipLabel, () => busyRef.current, t => riffRef.current(t)));
    if (!chip) { setChatOn(false); return false; }
    chipRef.current = chip;
    setChatHint(null);
    focusOneChat();
    return true;
  };

  const handleOpenChat = async () => {
    setChatHint(null);
    await openOneChat();
    if (oneChatOnScreen()) {
      setChatOn(true);
      armRiff();
      return;
    }
    setChatHint("Open the right-side chat panel to riff on this mock.");
  };

  return { folded, chatHint, armRiff, handleOpenChat, keepRiffing };
}

/** The mock preview: 1440px full pages scale to the stage width ("fit") or scroll at full size ("actual"); other HTML is fluid. */
export function MockStage({ current, active, scaleMode, scriptsAllowed }: {
  current: MockVersion;
  active: boolean;
  scaleMode: "fit" | "actual";
  scriptsAllowed: boolean;
}) {
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const stageRef = useRef<HTMLDivElement>(null);

  // Measure the preview stage so 1440px full pages scale smoothly to fit the available width.
  useEffect(() => {
    if (!active) return;
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) {
        setStageSize((prev) =>
          Math.abs(prev.width - rect.width) < 1 && Math.abs(prev.height - rect.height) < 1
            ? prev
            : { width: rect.width, height: rect.height },
        );
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [active, current.version]);

  const fullPage = looksLikeFullPage(current.html, current.createdBy);
  const availW = stageSize.width > 0 ? stageSize.width : 0;
  const fitScale = fullPage && availW > 0 ? Math.min(1, availW / CAPTURED_WIDTH) : 1;
  const scaled = fullPage && scaleMode === "fit";
  const frameHeight = scaled && fitScale > 0
    ? Math.max(CAPTURED_HEIGHT, Math.round((stageSize.height || CAPTURED_HEIGHT) / fitScale))
    : CAPTURED_HEIGHT;

  return (
    <div
      ref={stageRef}
      className={`mock-frame-stage${fullPage ? (scaled ? " fit" : " actual") : ""}`}
      data-testid="mock-frame-stage"
      data-scale-mode={fullPage ? scaleMode : "fluid"}
      tabIndex={fullPage && scaleMode === "actual" ? 0 : undefined}
      role={fullPage && scaleMode === "actual" ? "region" : undefined}
      aria-label={fullPage && scaleMode === "actual" ? "Actual size mock preview" : undefined}
    >
      {fullPage ? (
        <div
          className="mock-frame-sizer"
          style={scaled ? {
            width: Math.round(CAPTURED_WIDTH * fitScale),
            height: Math.round(frameHeight * fitScale),
          } : {
            width: CAPTURED_WIDTH,
            height: CAPTURED_HEIGHT,
          }}
        >
          <div
            className="mock-frame-viewport"
            style={{
              width: CAPTURED_WIDTH,
              height: scaled ? frameHeight : CAPTURED_HEIGHT,
              transform: scaled ? `scale(${fitScale})` : undefined,
            }}
          >
            <MockFrame
              html={current.html ?? ""}
              title={current.title ?? `Mock v${current.version}`}
              className="mock-artifact-frame mock-artifact-frame-fixed"
              scripts={scriptsAllowed}
            />
          </div>
        </div>
      ) : (
        <MockFrame
          html={current.html ?? ""}
          title={current.title ?? `Mock v${current.version}`}
          className="mock-artifact-frame"
          scripts={scriptsAllowed}
        />
      )}
    </div>
  );
}

/** Captured screens to start from, with honest loading, error and empty states. */
export function CapturedScreenGrid({ screens, screensLoading, screensError, busy, onPickScreen }: {
  screens: readonly UiPackScreen[];
  screensLoading: boolean;
  screensError: string | null;
  busy: boolean;
  onPickScreen?: (screenEntryId: string) => void;
}) {
  return (
    screensLoading ? (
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
    )
  );
}

export default function MockArtifactPane({
  versions,
  selectedVersion,
  busy = false,
  error,
  missingLink = false,
  onClearMissingLink,
  active = true,
  screens = [],
  screensLoading = false,
  screensError = null,
  currentArtifactId = null,
  mockHistory = [],
  onSelectHistoryMock,
  pendingCapture = null,
  onStartFreshCapture,
  onDismissPendingCapture,
  onPickScreen,
  onCreate,
  onRiff,
  onPin,
  onSelect,
  scriptsAllowed = false,
  onRunScripts,
  onPauseScripts,
}: MockArtifactPaneProps) {
  const [spec, setSpec] = useState("");
  const [scaleMode, setScaleMode] = useState<"fit" | "actual">("fit");
  const current = resolveSelected(versions, selectedVersion);
  const chipLabel = current ? riffChipLabel(current.title, current.version) : "";
  const { folded, chatHint, armRiff, handleOpenChat } = useRiffChip({ active, current, currentArtifactId, busy, chipLabel, onRiff });

  const prev = current ? previousVersion(versions, current.version) : null;
  const outside = isOutsideVersion(current);

  if (!current) {
    return (
      <div className="mock-artifact-pane" data-testid="mock-pane-empty">
        {missingLink ? (
          <div className="mock-missing-banner" role="status" data-testid="mock-missing-link">
            <span>The mock linked to this screen is missing or was removed. Pick a screen or paste HTML below to start a new one.</span>
            {onClearMissingLink ? (
              <button type="button" className="mock-btn" data-testid="mock-clear-missing" onClick={onClearMissingLink}>
                Start fresh
              </button>
            ) : null}
          </div>
        ) : (
          <p className="mock-empty-intro" data-testid="mock-empty-intro">
            Pick a captured screen or paste HTML to start a mock, then riff on it in chat.
          </p>
        )}
        <div className="mock-start-split">
          <section className="mock-start-screens" data-testid="mock-screen-picker" aria-label="Start from a real screen">
            <h3 className="mock-start-heading">Start from a real screen</h3>
            <CapturedScreenGrid screens={screens} screensLoading={screensLoading} screensError={screensError} busy={busy} onPickScreen={onPickScreen} />
          </section>
          <section className="mock-start-paste" data-testid="mock-paste-section" aria-label="Paste HTML or describe a screen">
            <h3 className="mock-start-heading">Paste a design</h3>
            <textarea
              className="mock-textarea"
              data-testid="mock-spec-input"
              aria-label="Paste HTML or describe what to build"
              placeholder="Paste HTML or describe what to build"
              value={spec}
              onChange={e => setSpec(e.target.value)}
            />
            <div className="mock-start-actions">
              <button
                type="button"
                className="mock-btn primary"
                data-testid="mock-create"
                disabled={busy || !spec.trim()}
                onClick={() => onCreate(spec)}
              >
                Start
              </button>
            </div>
          </section>
        </div>
        {error ? <div className="mock-error" role="alert" data-testid="mock-error">{error}</div> : null}
      </div>
    );
  }

  const fullPage = looksLikeFullPage(current.html, current.createdBy);

  const statusText = outside
    ? `Imported page (v${current.version}) — scripts paused.`
    : current.createdBy === "snapshot"
      ? `Screen capture (v${current.version}) — scripts paused.`
      : `Generated mock (v${current.version}) — scripts paused.`;

  return (
    <div className="mock-artifact-pane" data-testid="mock-pane">
      <div className="mock-artifact-bar" role="toolbar" aria-label="Mock controls">
        {mockHistory.length > 1 && currentArtifactId && onSelectHistoryMock ? (
          <select
            className="mock-select"
            data-testid="mock-history-picker"
            aria-label="Previous mocks"
            disabled={busy}
            value={currentArtifactId}
            onChange={e => onSelectHistoryMock(e.target.value)}
          >
            {mockHistory.map((id, idx) => (
              <option key={id} value={id}>{idx === 0 ? `Latest (${id.slice(0, 10)})` : `Previous ${idx} (${id.slice(0, 10)})`}</option>
            ))}
          </select>
        ) : null}
        <select
          className="mock-select"
          data-testid="mock-version-picker"
          aria-label="Version"
          value={current.version}
          onChange={e => onSelect(Number(e.target.value))}
        >
          {versions.map(v => <option key={v.version} value={v.version}>{`v${v.version}`}</option>)}
        </select>
        {outside ? <span className="mock-artifact-origin" data-testid="mock-origin-label">From outside</span> : null}
        <button type="button" className="mock-btn" data-testid="mock-undo" disabled={prev === null} onClick={() => prev !== null && onSelect(prev)}>Undo</button>
        <button type="button" className="mock-btn" data-testid="mock-pin" disabled={busy} onClick={() => onPin(current.version)}>Save as layout</button>
        {fullPage ? (
          <button
            type="button"
            className="mock-btn"
            data-testid="mock-scale-toggle"
            aria-pressed={scaleMode === "actual"}
            onClick={() => setScaleMode(m => (m === "fit" ? "actual" : "fit"))}
          >
            {scaleMode === "fit" ? "Actual size (1440px)" : "Fit to window"}
          </button>
        ) : null}
        <span className="mock-bar-grow" />
        {folded ? (
          <button type="button" className="mock-btn primary" data-testid="mock-riff-arm" disabled={busy} onClick={armRiff}>
            Riff in chat
          </button>
        ) : (
          <button type="button" className="mock-btn primary" data-testid="mock-open-chat" disabled={busy} onClick={() => void handleOpenChat()}>
            Open chat to riff
          </button>
        )}
      </div>

      {pendingCapture ? (
        <div className="mock-missing-banner" role="status" data-testid="mock-existing-capture-banner">
          <span>{`Opened existing mock for ${pendingCapture.name}.`}</span>
          <span className="mock-start-actions">
            {onStartFreshCapture ? (
              <button
                type="button"
                className="mock-btn primary"
                data-testid="mock-start-fresh-capture"
                disabled={busy}
                onClick={() => onStartFreshCapture(pendingCapture.screenEntryId)}
              >
                {`Start fresh from this screen (${pendingCapture.theme === "dark" ? "Dark" : "Light"})`}
              </button>
            ) : null}
            {onDismissPendingCapture ? (
              <button type="button" className="mock-btn" data-testid="mock-dismiss-capture" onClick={onDismissPendingCapture}>
                Dismiss
              </button>
            ) : null}
          </span>
        </div>
      ) : null}

      {!scriptsAllowed ? (
        <div className="mock-artifact-inert" role="status" data-testid="mock-scripts-off">
          <span>{statusText}</span>
          {onRunScripts ? (
            <button type="button" className="mock-btn" data-testid="mock-run-scripts" onClick={() => onRunScripts(current.version)}>
              Run scripts
            </button>
          ) : null}
        </div>
      ) : (
        <div className="mock-artifact-inert mock-scripts-on" role="status" data-testid="mock-scripts-on">
          <span>{`Scripts on (v${current.version}).`}</span>
          {onPauseScripts ? (
            <button type="button" className="mock-btn" data-testid="mock-pause-scripts" onClick={() => onPauseScripts(current.version)}>
              Pause scripts
            </button>
          ) : null}
        </div>
      )}

      {chatHint ? <div className="mock-chat-hint" role="status" data-testid="mock-chat-hint">{chatHint}</div> : null}

      <MockStage current={current} active={active} scaleMode={scaleMode} scriptsAllowed={scriptsAllowed} />

      {error ? <div className="mock-error" role="alert" data-testid="mock-error">{error}</div> : null}
    </div>
  );
}
