import { useRef, useState } from "react";
import { saveController, type LaneDef, type TeamDef } from "./teams";

export function DeskControllerFlip({ team, lane, phone = false }: { team: TeamDef; lane?: LaneDef; phone?: boolean }) {
  const oneChat = (lane?.controller ?? team.controller) === "one-chat";
  const laneName = lane?.name || lane?.id;
  const label = oneChat ? "Back to Classic" : lane ? "Flip to One Chat" : "Flip project to One Chat";
  const phoneLaneLabel = oneChat ? `Back to Classic · ${laneName}` : `Flip ${laneName} to One Chat`;
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function flip() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await saveController(team.id, lane?.id, oneChat ? "classic" : "one-chat");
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
        data-testid={lane ? "lane-controller-flip-btn" : "project-controller-flip-btn"}
        title={lane ? `${lane.name} controller` : "Project default controller. Lane overrides stay in effect."}
        onClick={() => void flip()}>
        {busy ? "Saving…" : phone && lane ? phoneLaneLabel : label}
      </button>
      {error && <span role="alert">{error}</span>}
    </span>
  );
}
