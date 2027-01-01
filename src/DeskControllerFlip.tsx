import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { RevertToClassic } from "./BoringShellV2";
import { oneChatLaneIds } from "./shellV2Logic";
import { saveController, type TeamDef } from "./teams";

export const ONE_CHAT_ENTRY_LABEL = "Try One Chat";
export const ONE_CHAT_LEAVE_LABEL = "Leave One Chat (back to lanes)";
export const CLASSIC_DISTINCTION = "Classic keeps persistent lanes. One Chat uses temporary specialist teams.";
export const ONE_CHAT_DISTINCTION = "One Chat uses temporary specialist teams. Classic keeps persistent lanes.";

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function countLaneOverrides(team: TeamDef): { classic: number; oneChat: number } {
  const seen = new Set<string>();
  let classic = 0;
  let oneChat = 0;
  for (const lane of team.lanes ?? []) {
    if (!lane || typeof lane.id !== "string") continue;
    const key = lane.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (lane.controller === "classic") classic += 1;
    else if (lane.controller === "one-chat") oneChat += 1;
  }
  return { classic, oneChat };
}

export function controllerModeCopy(team: TeamDef): {
  defaultLabel: string;
  classicOverrides: number;
  oneChatOverrides: number;
  overridesNote: string;
  modeSummary: string;
  distinction: string;
  entryTitle: string;
} {
  const oneChat = team.controller === "one-chat";
  const { classic: classicOverrides, oneChat: oneChatOverrides } = countLaneOverrides(team);
  if (oneChat) {
    const defaultLabel = "Default: One Chat";
    const modeSummary = oneChatOverrides > 0
      ? `${defaultLabel} · ${plural(oneChatOverrides, "lane override", "lane overrides")} on One Chat`
      : classicOverrides > 0
        ? defaultLabel
        : `${defaultLabel} · no overrides`;
    return {
      defaultLabel,
      classicOverrides,
      oneChatOverrides,
      overridesNote: "",
      modeSummary,
      distinction: ONE_CHAT_DISTINCTION,
      entryTitle: "",
    };
  }
  const parts: string[] = [];
  if (classicOverrides > 0) parts.push(`${plural(classicOverrides, "lane override", "lane overrides")} pinned Classic`);
  if (oneChatOverrides > 0) parts.push(`${plural(oneChatOverrides, "lane override", "lane overrides")} on One Chat`);
  const defaultLabel = "Default: Classic";
  const overridesNote = parts.join(" · ");
  const modeSummary = overridesNote ? defaultLabel : `${defaultLabel} · no overrides`;
  const entryTitle = classicOverrides > 0
    ? `${defaultLabel} (persistent lanes). Switch to One Chat (one project conversation with temporary specialist teams). ${plural(classicOverrides, "lane override stays", "lane overrides stay")} Classic.`
    : oneChatOverrides > 0
      ? `${defaultLabel} (persistent lanes). Switch to One Chat (one project conversation with temporary specialist teams). ${plural(oneChatOverrides, "lane override is", "lane overrides are")} already on One Chat.`
      : `${defaultLabel} (persistent lanes). Switch to One Chat (one project conversation with temporary specialist teams).`;
  return {
    defaultLabel,
    classicOverrides,
    oneChatOverrides,
    overridesNote,
    modeSummary,
    distinction: CLASSIC_DISTINCTION,
    entryTitle,
  };
}

type HostKind = "menu" | "overview" | "topbar";

function detectHostKind(el: Element): HostKind {
  if (el.closest(".boring-topbar, .project-mock-frame .boring-overview-bar")) return "topbar";
  if (el.closest(".boring-overview-actions")) return "overview";
  return "menu";
}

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
  const { overridesNote, modeSummary, distinction, entryTitle } = controllerModeCopy(team);
  const legacyOneChatCount = !oneChat ? oneChatLaneIds(team).length : 0;
  const showLegacy = !oneChat && showLegacyRevert && legacyOneChatCount > 0;
  const revertMounted = oneChat || showLegacy;
  const buttonClassName = phone ? "btn ghost phone-usage-btn" : "boring-switch-pill";
  const instanceClass = `desk-controller-flip-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const pending = useRef(false);
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const entryBtn = useRef<HTMLButtonElement | null>(null);
  const dismissBtn = useRef<HTMLButtonElement | null>(null);
  const refocusAfterRevert = useRef(false);
  const wasOneChat = useRef(oneChat);
  const [hostKind, setHostKind] = useState<HostKind>("menu");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revertFeedback, setRevertFeedback] = useState<{ text: string; error: boolean } | null>(null);
  const showRevertFeedback = !revertMounted && !!revertFeedback;

  useLayoutEffect(() => {
    if (oneChat) {
      const root = document.getElementsByClassName(instanceClass)[0];
      if (!root) return;
      const kind = detectHostKind(root);
      if (kind === "topbar") {
        const btn = root.querySelector<HTMLButtonElement>('[data-testid="project-controller-flip-btn"]');
        if (!btn) return;
        const prevTitle = btn.title;
        btn.title = `${modeSummary}. ${distinction} ${prevTitle}`.trim();
        return () => { btn.title = prevTitle; };
      }
      const noteEl = document.createElement("span");
      noteEl.className = "desk-controller-overrides";
      noteEl.dataset.testid = "controller-mode-note";
      noteEl.style.lineHeight = "1.35";
      if (kind === "overview") {
        noteEl.style.flexBasis = "100%";
        noteEl.style.minWidth = "100%";
      }
      const line1 = document.createElement("span");
      line1.style.display = "block";
      line1.textContent = modeSummary;
      const line2 = document.createElement("span");
      line2.style.display = "block";
      line2.textContent = distinction;
      noteEl.append(line1, line2);
      const before = root.querySelector(":scope > .shell-v2-lift, :scope > .shell-v2-revert-note");
      root.insertBefore(noteEl, before);
      return () => { noteEl.remove(); };
    }
    const wrap = wrapRef.current;
    if (!wrap) return;
    setHostKind(detectHostKind(wrap));
  }, [oneChat, instanceClass, modeSummary, distinction]);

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
        className={`shell-v2-revert desk-controller-flip ${instanceClass}`}
        discloseOverrides
        onNoteChange={handleNoteChange}
        onReverted={handleReverted}
      />
    );
  }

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
    <span ref={wrapRef} className="desk-controller-flip-wrap"
      data-owns-escape={showRevertFeedback ? "" : undefined}
      onKeyDown={event => {
        if (event.key !== "Escape" || !showRevertFeedback) return;
        event.preventDefault();
        event.stopPropagation();
        closeRevertFeedback();
      }}>
      <button type="button" ref={entryBtn} className={buttonClassName} disabled={busy}
        data-testid="project-controller-flip-btn"
        title={entryTitle}
        onClick={() => void flip()}>
        {busy ? "Saving…" : ONE_CHAT_ENTRY_LABEL}
      </button>
      {overridesNote && (
        <span className="desk-controller-overrides" data-testid="controller-overrides-note">
          {overridesNote}
        </span>
      )}
      {hostKind !== "topbar" && (
        <span className="desk-controller-overrides" data-testid="controller-mode-note"
          style={hostKind === "overview"
            ? { lineHeight: 1.35, flexBasis: "100%", minWidth: "100%" }
            : { lineHeight: 1.35 }}>
          <span style={{ display: "block" }}>{modeSummary}</span>
          <span style={{ display: "block" }}>{distinction}</span>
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
