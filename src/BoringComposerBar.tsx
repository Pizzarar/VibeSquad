import { useId, useState, type ReactNode } from "react";
import { UtilityIcon } from "./utilityIcons";
import { useSkin } from "./useSkin";

export const PLAIN_SECRET_TITLE = "Share a password or key. It goes into a private file and never shows in the chat.";

/**
 * B16 (Normal mode only): the composer's bottom toolbar row. Left = attach / secure input / park in inbox, middle = the shared
 * useAgentConfig controls (provider, model, thinking, mode), right = Stop / Interrupt / Send. Purely presentational: Composer owns
 * the state and the shared hook (lifted into AgentDrawer) supplies the control nodes. Psycho keeps ComposerMore.
 */
export type BoringComposerBarProps = {
  providerSelect?: ReactNode;
  modelControl?: ReactNode;
  thinkingSelect?: ReactNode;
  modeSelect?: ReactNode;
  /** One-click "Switch to X" (shared hook) when the provider can be swapped. */
  providerSwitchBtn?: ReactNode;
  /** e.g. "Switching to Gemini on your next message" while a provider switch is staged. */
  stagedHint?: string | null;
  isBs: boolean;
  inboxParking: boolean;
  /** Overrides the park button tooltip (an empty draft with no One Chat to hand it to). */
  parkTitle?: string;
  /** Accessible name for Park: states the action (draft an idea vs park the draft). */
  parkAria?: string;
  running: boolean;
  sendDisabled: boolean;
  interruptDisabled: boolean;
  interruptTitle: string;
  sendTitle?: string;
  onAttach: () => void;
  onSecret: () => void;
  onPark: () => void;
  /** Conference B2: only on the RiffBot. */
  onAskSecondModel?: () => void;
  onStop: () => void;
  onInterrupt: () => void;
  onSend: () => void;
};

export function BoringComposerBar(p: BoringComposerBarProps) {
  const [configOpen, setConfigOpen] = useState(false);
  const configId = useId();
  const plain = useSkin();
  return (
    <div className="boring-composer-bar" data-testid="boring-composer-bar" role="toolbar" aria-label="Composer controls">
      <div className="boring-composer-actions">
        <button type="button" className="boring-composer-icon" data-testid="boring-composer-attach-btn" title="Attach file or image" aria-label="Attach file or image" onClick={p.onAttach}>
          <UtilityIcon kind="attach" />
        </button>
        <button type="button" className="boring-composer-icon" data-testid="boring-composer-secret-btn" title={plain ? PLAIN_SECRET_TITLE : "Insert sealed secret (written to 0600 temp file, never shown in chat)"} aria-label="Secure Input" onClick={p.onSecret}>
          <UtilityIcon kind="secret" />
        </button>
        {p.onAskSecondModel && (
          <button type="button" className="boring-composer-icon boring-composer-ask-guest" data-testid="boring-composer-ask-guest-btn" title="Ask a second model: one read-only guest answer in this thread" aria-label="Ask a second model" onClick={p.onAskSecondModel}>
            <UtilityIcon kind="guest" />
          </button>
        )}
        {p.isBs && (
          <button type="button" className="boring-composer-icon boring-composer-park" data-testid="boring-composer-park-btn" title={p.parkTitle ?? "Park draft into Idea Inbox (0 tokens)"} aria-label={p.parkAria ?? "Park in Inbox"} aria-disabled={p.inboxParking || undefined} onClick={() => { if (!p.inboxParking) p.onPark(); }}>
            <UtilityIcon kind="park" />
            <span className="boring-composer-park-label">Park</span>
          </button>
        )}
      </div>
      <button type="button" className="btn small boring-composer-config-toggle" aria-expanded={configOpen}
        aria-controls={configId} onClick={() => setConfigOpen(open => !open)}>Model settings</button>
      <div id={configId} className="boring-composer-cfg" data-open={configOpen || undefined} data-testid="boring-composer-cfg" role="group" aria-label="Model and mode">
        {p.providerSelect}
        {p.modelControl}
        {(p.thinkingSelect || p.modeSelect) && (
          <span className="boring-composer-pair">
            {p.thinkingSelect && <span className="boring-composer-field"><span className="boring-composer-field-label" aria-hidden="true">Think</span>{p.thinkingSelect}</span>}
            {p.modeSelect && <span className="boring-composer-field"><span className="boring-composer-field-label" aria-hidden="true">Mode</span>{p.modeSelect}</span>}
          </span>
        )}
      </div>
      {p.providerSwitchBtn}
      {p.stagedHint && <div className="boring-composer-staged" data-testid="boring-composer-staged" role="status">{p.stagedHint}</div>}
      <div className="boring-composer-send">
        {p.running && (
          <button type="button" className="btn ghost composer-stop-btn" title="Stop the current turn (keeps the agent)" aria-label="Stop" data-testid="composer-stop-btn" onClick={p.onStop}>
            <UtilityIcon kind="stop" />
          </button>
        )}
        {p.running && (
          <button type="button" className="btn warn composer-interrupt-btn" disabled={p.interruptDisabled} title={p.interruptTitle} data-testid="composer-interrupt-btn" onClick={p.onInterrupt}>
            <UtilityIcon kind="interrupt" />
            <span>Interrupt &amp; send</span>
          </button>
        )}
        <button type="button" className="btn boring-composer-send-btn" data-testid="boring-composer-send-btn" disabled={p.sendDisabled} title={p.sendTitle} onClick={p.onSend}>
          {p.running ? "Queue" : "Send"}
        </button>
      </div>
    </div>
  );
}
