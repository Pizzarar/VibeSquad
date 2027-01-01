import { useEffect, useRef, useState } from "react";
import { RevertToClassic } from "./BoringShellV2";
import { oneChatLaneIds } from "./shellV2Logic";
import { saveController, type TeamDef } from "./teams";

export const ONE_CHAT_ENTRY_LABEL = "Try One Chat";
export const ONE_CHAT_LEAVE_LABEL = "Leave One Chat (back to lanes)";

export function DeskControllerFlip({
  team,
  phone = false,
  showLegacyRevert = false,
  onFlipped,
}: {
  team: TeamDef;
  phone?: boolean;
  showLegacyRevert?: boolean;
  onFlipped?: (next: "classic" | "one-chat") => void;
}) {
  const oneChat = team.controller === "one-chat";
  const classicOverrides = !oneChat
    ? (team.lanes ?? []).filter(l => l && l.controller === "classic").length
    : 0;
  const legacyOneChatCount = !oneChat ? oneChatLaneIds(team).length : 0;
  const showLegacy = !oneChat && showLegacyRevert && legacyOneChatCount > 0;
  const revertMounted = oneChat || showLegacy;
  const buttonClassName = phone ? "btn ghost phone-usage-btn" : "boring-switch-pill";
  const pending = useRef(false);
  const entryBtn = useRef<HTMLButtonElement | null>(null);
  const dismissBtn = useRef<HTMLButtonElement | null>(null);
  const refocusAfterRevert = useRef(false);
  const wasOneChat = useRef(oneChat);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revertFeedback, setRevertFeedback] = useState<{ text: string; error: boolean } | null>(null);
  const showRevertFeedback = !revertMounted && !!revertFeedback;

  useEffect(() => {
    if (oneChat && !wasOneChat.current && revertFeedback) {
      setRevertFeedback(null);
      refocusAfterRevert.current = false;
    }
    wasOneChat.current = oneChat;
  }, [oneChat, revertFeedback]);

  useEffect(() => {
    if (!refocusAfterRevert.current || !showRevertFeedback) return;
    refocusAfterRevert.current = false;
    if (document.activeElement && document.activeElement !== document.body) return;
    if (entryBtn.current && !entryBtn.current.disabled) entryBtn.current.focus();
    else dismissBtn.current?.focus();
  }, [showRevertFeedback]);

  const handleNoteChange = (next: { text: string; error: boolean } | null) => {
    setRevertFeedback(next);
    refocusAfterRevert.current = next !== null;
  };

  const handleReverted = (note: string) => {
    setRevertFeedback({ text: note, error: false });
    refocusAfterRevert.current = true;
    onFlipped?.("classic");
  };

  const closeRevertFeedback = () => {
    setRevertFeedback(null);
    refocusAfterRevert.current = false;
    if (entryBtn.current && !entryBtn.current.disabled) entryBtn.current.focus();
  };

  if (oneChat) {
    return (
      <RevertToClassic
        project={{ id: team.id, name: team.name || team.id }}
        label={ONE_CHAT_LEAVE_LABEL}
        buttonClassName={buttonClassName}
        testId="project-controller-flip-btn"
        className="shell-v2-revert desk-controller-flip"
        discloseOverrides
        onNoteChange={handleNoteChange}
        onReverted={handleReverted}
      />
    );
  }

  const title = classicOverrides > 0
    ? `Switch this project to One Chat (single project conversation). ${classicOverrides} lane ${classicOverrides === 1 ? "override stays" : "overrides stay"} Classic.`
    : "Switch this project to One Chat (single project conversation).";

  async function flip() {
    if (pending.current) return;
    pending.current = true;
    refocusAfterRevert.current = false;
    setBusy(true);
    setError("");
    setRevertFeedback(null);
    try {
      await saveController(team.id, undefined, "one-chat");
      onFlipped?.("one-chat");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not change the controller.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <span className="desk-controller-flip-wrap"
      data-owns-escape={showRevertFeedback ? "" : undefined}
      onKeyDown={event => {
        if (event.key !== "Escape" || !showRevertFeedback) return;
        event.preventDefault();
        event.stopPropagation();
        closeRevertFeedback();
      }}>
      <button type="button" ref={entryBtn} className={buttonClassName} disabled={busy}
        data-testid="project-controller-flip-btn"
        title={title}
        onClick={() => void flip()}>
        {busy ? "Saving…" : ONE_CHAT_ENTRY_LABEL}
      </button>
      {classicOverrides > 0 && (
        <span className="desk-controller-overrides" data-testid="controller-overrides-note">
          {`${classicOverrides} lane ${classicOverrides === 1 ? "override" : "overrides"} pinned Classic`}
        </span>
      )}
      {showLegacy && (
        <RevertToClassic
          project={{ id: team.id, name: team.name || team.id }}
          buttonClassName={buttonClassName}
          testId="legacy-revert-one-chat-btn"
          className="shell-v2-revert desk-controller-flip"
          onNoteChange={handleNoteChange}
          onReverted={handleReverted}
        />
      )}
      {showRevertFeedback && (
        <div className={revertFeedback.error ? "shell-v2-revert-note shell-v2-revert-error" : "shell-v2-revert-note"} data-testid="shell-v2-revert-note">
          <span role={revertFeedback.error ? "alert" : "status"}>
            {revertFeedback.error ? `${revertFeedback.text} (current view now shows Classic)` : revertFeedback.text}
          </span>
          <button type="button" ref={dismissBtn} className="shell-v2-revert-dismiss"
            data-testid="shell-v2-revert-dismiss" aria-label="Dismiss"
            onClick={closeRevertFeedback}>×</button>
        </div>
      )}
      {error && <span role="alert">{error}</span>}
    </span>
  );
}
