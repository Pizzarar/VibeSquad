import { useRef, useState } from "react";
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
  const buttonClassName = phone ? "btn ghost phone-usage-btn" : "boring-switch-pill";
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  if (oneChat) {
    return (
      <RevertToClassic
        project={{ id: team.id, name: team.name || team.id }}
        label={ONE_CHAT_LEAVE_LABEL}
        buttonClassName={buttonClassName}
        testId="project-controller-flip-btn"
        className="shell-v2-revert desk-controller-flip"
        discloseOverrides
        onReverted={() => onFlipped?.("classic")}
      />
    );
  }

  const title = classicOverrides > 0
    ? `Switch this project to One Chat (single project conversation). ${classicOverrides} lane ${classicOverrides === 1 ? "override stays" : "overrides stay"} Classic.`
    : "Switch this project to One Chat (single project conversation).";

  async function flip() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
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
    <span className="desk-controller-flip-wrap">
      <button type="button" className={buttonClassName} disabled={busy}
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
      {showLegacyRevert && legacyOneChatCount > 0 && (
        <RevertToClassic
          project={{ id: team.id, name: team.name || team.id }}
          buttonClassName={buttonClassName}
          testId="legacy-revert-one-chat-btn"
          className="shell-v2-revert desk-controller-flip"
          onReverted={() => onFlipped?.("classic")}
        />
      )}
      {error && <span role="alert">{error}</span>}
    </span>
  );
}
