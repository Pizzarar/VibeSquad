// @Dra M3a: props-driven pane for a mock artifact. No server calls here; the host wires the callbacks (M3b).
import { useEffect, useRef, useState } from "react";
import { focusOneChat } from "./prefillOverlordChat";
import { oneChatOnScreen, riffChipLabel } from "./mockRiffChip";
import { getOneChatArmed, oneChatFoldOn, setOneChatChip } from "./oneChatPrefill";
import MockFrame from "./MockFrame";
import { previousVersion, resolveSelected, type MockVersion } from "./mockArtifactView";

export type MockArtifactPaneProps = {
  versions: MockVersion[];
  selectedVersion: number | null;
  busy?: boolean;
  error?: string | null;
  /** Seed the riff box (tests / restored drafts). */
  initialRiff?: string;
  onCreate: (spec: string) => void;
  onRiff: (instruction: string) => void;
  onPin: (version: number) => void;
  onSelect: (version: number) => void;
  /** @Dra seat fix H2: may the selected version's scripts run? (default false: fail closed) false shows a script-less preview and a "Run it" button. */
  scriptsAllowed?: boolean;
  onRunScripts?: (version: number) => void;
};

export default function MockArtifactPane({ versions, selectedVersion, busy = false, error, initialRiff = "", onCreate, onRiff, onPin, onSelect, scriptsAllowed = false, onRunScripts }: MockArtifactPaneProps) {
  const [spec, setSpec] = useState("");
  const [riff, setRiff] = useState(initialRiff);
  const current = resolveSelected(versions, selectedVersion);
  const [chatOn, setChatOn] = useState(false);
  const riffRef = useRef(onRiff);
  riffRef.current = onRiff;
  const folded = chatOn && oneChatFoldOn("f7");
  const chipLabel = current ? riffChipLabel(current.title, current.version) : "";
  useEffect(() => { setChatOn(oneChatOnScreen()); }, [current?.version]);
  // Only this pane's own chip is ever cleared on the way out; a newer one belongs to someone else.
  useEffect(() => () => { const c = getOneChatArmed().chip; if (c && c.label.startsWith("Riffing: ")) setOneChatChip(null); }, []);
  const armRiff = () => {
    // The chip owns the route: the typed text goes to the same onRiff the old box used.
    setOneChatChip({ label: chipLabel, payload: { send: (t: string) => { const x = t.trim(); if (x) riffRef.current(x); } } });
    focusOneChat();
  };
  const prev = current ? previousVersion(versions, current.version) : null;

  if (!current) {
    return (
      <div className="mock-artifact-pane" data-testid="mock-pane-empty">
        <textarea data-testid="mock-spec-input" aria-label="Paste a spec" placeholder="Paste a spec to start" value={spec} onChange={e => setSpec(e.target.value)} />
        <button type="button" data-testid="mock-create" disabled={busy || !spec.trim()} onClick={() => onCreate(spec)}>Start</button>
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
        <button type="button" data-testid="mock-undo" disabled={prev === null} onClick={() => prev !== null && onSelect(prev)}>Undo</button>
        <button type="button" data-testid="mock-pin" disabled={busy} onClick={() => onPin(current.version)}>Pin as layout spec</button>
      </div>
      {!scriptsAllowed ? (
        <div className="mock-artifact-inert" role="status" data-testid="mock-scripts-off">
          <span>Model-written v{current.version}: preview without scripts.</span>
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
