import { useRef, useState } from "react";
import { saveController, type TeamDef } from "./teams";

export function DeskControllerFlip({
  team,
  phone = false,
  compact = false,
  onFlipped,
}: {
  team: TeamDef;
  phone?: boolean;
  compact?: boolean;
  onFlipped?: (next: "classic" | "one-chat") => void;
}) {
  const oneChat = team.controller === "one-chat";
  const label = oneChat ? "Back to Classic" : compact ? "Try One Chat" : "Flip project to One Chat";
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function flip() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    const next = oneChat ? "classic" : "one-chat";
    try {
      await saveController(team.id, undefined, next);
      onFlipped?.(next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not change the controller.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <span>
      <button type="button" className={phone ? "btn ghost phone-usage-btn" : "boring-switch-pill"} disabled={busy}
        data-testid="project-controller-flip-btn"
        title={oneChat ? "Switch this project back to Classic lanes and chats." : "Switch this project to One Chat (single project conversation)."}
        onClick={() => void flip()}>
        {busy ? "Saving…" : label}
      </button>
      {error && <span role="alert">{error}</span>}
    </span>
  );
}
