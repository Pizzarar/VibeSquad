// Pinned teams step 3: the team brief editor (docs/PLAN_PINNED_FEATURES.md §3).
// Opens docs/brainstorm/<lane>.md and saves it through the existing summary endpoint.
import { useCallback, useEffect, useMemo, useState } from "react";
import { isImeComposing } from "./IdeaInbox";
import { noteBriefPing } from "./oneChatBriefNote";
import { MermaidView } from "./MermaidView";
import { sendMessage, usePaseo } from "./paseo";
import { briefDiffSummary, briefPathFor, briefShrinkWarning } from "./pins";
import { onOpenBriefEditor, type BriefTarget } from "./pinActions";
import { ProposalsDocView, SinceLastRead } from "./ProposalsDocView";
import { Modal } from "./TeamActions";
import { findCrossTeamBrainstorm, resolve } from "./teams";
import { MarkdownRenderer, tokenizeMarkdown } from "./Timeline";
import { useDeviceRole } from "./userName";

const MAX_BRIEF_CHARS = 20_000;

export function extractBriefMermaidBlocks(markdown: string): string[] {
  return tokenizeMarkdown(markdown, true)
    .filter((tok): tok is { type: "code_block"; lang: string; code: string } =>
      tok.type === "code_block" && tok.lang.trim().toLowerCase() === "mermaid",
    )
    .map((tok) => tok.code);
}

type Props = BriefTarget & { onClose: () => void };

export function BriefEditor({ laneId, laneName, squadId, initialView, onClose }: Props) {
  const { agents } = usePaseo();
  const owner = useDeviceRole() === "owner";
  const live = useMemo(() => {
    const members = resolve(agents);
    return findCrossTeamBrainstorm(squadId ? members.filter(({ team }) => team.id === squadId) : members, laneId);
  }, [agents, laneId, squadId]);
  const [original, setOriginal] = useState("");
  const [text, setText] = useState("");
  const [path, setPath] = useState(briefPathFor(laneId));
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [mode, setMode] = useState<"edit" | "preview">("edit");
  const [tab, setTab] = useState<"brief" | "proposals">(initialView ? "proposals" : "brief");
  const [proposalsOpened, setProposalsOpened] = useState(!!initialView);
  const [proposalDirty, setProposalDirty] = useState(false);
  const [notifyBrainstorm, setNotifyBrainstorm] = useState(false);
  const [briefGeneration, setBriefGeneration] = useState(0);
  const dirty = text !== original;
  const mermaidBlocks = useMemo(() => extractBriefMermaidBlocks(text), [text]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const query = new URLSearchParams(squadId ? { lane: laneId, team: squadId } : { lane: laneId });
    fetch(`/__vibesquad/brainstorm-summary?${query}`)
      .then((r) => r.json())
      .then((body: { ok?: boolean; content?: string; path?: string; error?: string }) => {
        if (cancelled) return;
        if (!body.ok) throw new Error(body.error ?? "Could not load the brief");
        setOriginal(String(body.content ?? ""));
        setText(String(body.content ?? ""));
        if (body.path) setPath(body.path);
      })
      .catch((e) => !cancelled && setError(String(e?.message ?? e)))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [laneId, squadId]);

  // No scary clicks: closing with unsaved edits needs a second tap.
  const close = useCallback(() => {
    if ((dirty || proposalDirty) && !confirmDiscard) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }, [dirty, proposalDirty, confirmDiscard, onClose]);

  const save = async () => {
    if (saving || loading || !dirty) return;
    // Same guard as the server's brief writes (server/brief-write.mjs): explain it here instead of a bare 400.
    const shrink = briefShrinkWarning(original, text);
    if (shrink) {
      setError(shrink);
      return;
    }
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/__vibesquad/brainstorm-summary", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ laneId, teamId: squadId, content: text }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.ok) throw new Error(body.error ?? `Save failed (${res.status})`);
      setOriginal(text);
      setBriefGeneration((value) => value + 1);
      if (owner && notifyBrainstorm && live) {
        const summary = briefDiffSummary(original, text);
        try {
          await sendMessage(live.agent.id, `Brief updated: ${summary}. Re-read ${path}.`);
          noteBriefPing(live.agent.title ?? "the brainstorm", summary);
        } catch (e) {
          setError(`Brief saved. Brainstorm notification failed: ${(e as Error).message}`);
          return;
        }
      }
      if (!proposalDirty) onClose();
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    } finally {
      setSaving(false);
    }
  };

  const over = text.length >= MAX_BRIEF_CHARS;
  return (
    <Modal
      title={`${tab === "proposals" ? "Proposals" : "Brief"} · ${laneName || laneId}`}
      onClose={close}
      wide
      footer={
        <>
          <span className={over ? "stat-alert" : "muted"}>
            {confirmDiscard
              ? "Unsaved changes. Close again to discard."
              : error
                ? error
                : ""}
          </span>
          <button className="btn ghost" onClick={close}>
            {confirmDiscard ? "Discard" : dirty || proposalDirty ? "Cancel" : "Close"}
          </button>
          {tab === "brief" && <button className="btn ok" disabled={!dirty || saving || loading || over} onClick={() => void save()} data-testid="brief-save">
            {saving ? "Saving…" : "Save"}
          </button>}
        </>
      }
    >
      <div role="group" aria-label="Lane document" style={{ display: "flex", gap: 4, marginBottom: 8 }}>
        <button type="button" className={`btn ghost${tab === "brief" ? " active" : ""}`} aria-pressed={tab === "brief"}
          onClick={() => setTab("brief")}>Brief</button>
        <button type="button" className={`btn ghost${tab === "proposals" ? " active" : ""}`} aria-pressed={tab === "proposals"}
          onClick={() => { setProposalsOpened(true); setTab("proposals"); }}>Proposals</button>
      </div>
      {proposalsOpened && <div hidden={tab !== "proposals"}>
        <ProposalsDocView lane={laneId} team={squadId} owner={owner} initialMode={initialView}
          onDirtyChange={(value) => { setProposalDirty(value); setConfirmDiscard(false); }} />
      </div>}
      <div hidden={tab !== "brief"}>
        <div className="brief-editor">
          <div className="brief-editor-meta">
            <code>{path}</code>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <div className="brief-mode-tabs" style={{ display: "inline-flex", gap: 4 }}>
                <button
                  type="button"
                  className={`btn ghost${mode === "edit" ? " active" : ""}`}
                  data-testid="brief-edit-tab"
                  style={{ padding: "1px 6px", fontSize: 11 }}
                  onClick={() => setMode("edit")}
                >
                  Edit
                </button>
                <button
                  type="button"
                  className={`btn ghost${mode === "preview" ? " active" : ""}`}
                  data-testid="brief-preview-tab"
                  style={{ padding: "1px 6px", fontSize: 11 }}
                  onClick={() => setMode("preview")}
                >
                  Preview
                </button>
              </div>
              <span className={over ? "stat-alert" : "muted"}>
                {text.length.toLocaleString()} / {MAX_BRIEF_CHARS.toLocaleString()} chars
              </span>
            </div>
          </div>
          {owner && <SinceLastRead lane={laneId} team={squadId} doc="brief" generation={briefGeneration} />}
          {owner && live && <label>
            <input type="checkbox" checked={notifyBrainstorm} onChange={(event) => setNotifyBrainstorm(event.target.checked)} />
            Notify Brainstorm
          </label>}
          {loading ? (
            <div className="muted">Loading brief…</div>
          ) : mode === "preview" ? (
            <div
              className="brief-editor-preview"
              data-testid="brief-preview"
              style={{ flex: 1, overflowY: "auto", padding: "10px 12px" }}
            >
              <MarkdownRenderer text={text} doc />
            </div>
          ) : (
            <>
              <textarea
                className="brief-editor-text"
                data-testid="brief-editor-text"
                value={text}
                autoFocus
                spellCheck={false}
                onChange={(e) => {
                  setText(e.target.value);
                  setConfirmDiscard(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !isImeComposing(e)) {
                    e.preventDefault();
                    void save();
                  }
                }}
              />
              {mermaidBlocks.length > 0 && (
                <div
                  className="brief-mermaid-preview"
                  data-testid="brief-mermaid-preview"
                  style={{ maxHeight: 260, overflowY: "auto" }}
                >
                  {mermaidBlocks.map((code, idx) => (
                    <MermaidView key={idx} code={code} />
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

/** Mount once near the app root. Renders the brief editor whenever openBriefEditor() is called. */
export function BriefEditorHost() {
  const [target, setTarget] = useState<BriefTarget | null>(null);
  useEffect(() => onOpenBriefEditor(setTarget), []);
  if (!target) return null;
  return <BriefEditor key={JSON.stringify([target.squadId, target.laneId, target.initialView])} {...target} onClose={() => setTarget(null)} />;
}
