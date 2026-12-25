import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { usePhoneBackLayer } from "./phoneBack";
import { ContextChip, SourceChatChip } from "./ContextChip";
import type { ViewProposal } from "./proposalsViewLogic";
import { showPinToast } from "./PinIdeas";
import { formatObjectRef } from "./objectRef";
import { runnerFetchTimeline } from "./runnerBridge";
import { describePromiseError, plainExcerptText } from "./applyToPromiseErrors";
import { useSkin } from "./useSkin";
import type { Entry } from "./Timeline";
import "./applyToPromise.css";

type Source = { teamId: string; laneId: string; sourceRef: string; text: string; targetSha?: string };
type CaptureSource = Source & { conversation?: { label: string; agentId?: string | null }; lanes?: { id: string; name: string }[] };
const openEvent = "vs:apply-to-promise";

export function openApplyToPromise(source: Source) {
  const text = source.text.trim();
  window.dispatchEvent(new CustomEvent<Source>(openEvent, {
    detail: { ...source, text: text.length > 4000 ? text.slice(0, 3999) + "…" : text },
  }));
}

export function applyFromConversation(teamId: string, laneId: string, label: string, agentId?: string | null, lanes?: CaptureSource["lanes"]) {
  window.dispatchEvent(new CustomEvent<CaptureSource>(openEvent, {
    detail: { teamId, laneId, sourceRef: formatObjectRef("lane", `${teamId}/${laneId}`), text: "", conversation: { label, agentId }, lanes },
  }));
}

export function ApplyToPromiseSheet() {
  const [source, setSource] = useState<CaptureSource | null>(null);
  useEffect(() => {
    const open = (event: Event) => setSource((event as CustomEvent<CaptureSource>).detail);
    window.addEventListener(openEvent, open);
    return () => window.removeEventListener(openEvent, open);
  }, []);
  return source && <CaptureForm key={source.sourceRef} source={source} close={() => setSource(null)} />;
}

class PromiseApiError extends Error {
  code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

async function request(path: string, init: RequestInit) {
  const response = await fetch("/__vibesquad/proposals" + path, init);
  let body: { ok?: boolean; error?: string; code?: string; proposals?: ViewProposal[] } = {};
  try {
    body = await response.json();
  } catch {
    throw new PromiseApiError(`HTTP ${response.status} ${response.statusText}`.trim());
  }
  if (!response.ok || !body.ok) {
    throw new PromiseApiError(body.error ?? (`HTTP ${response.status} ${response.statusText}`.trim() || "Could not access promises."), body.code);
  }
  return body;
}

function CaptureForm({ source, close }: { source: CaptureSource; close: () => void }) {
  const plain = useSkin();
  const { teamId, conversation, lanes } = source;
  const [laneId, setLaneId] = useState(source.laneId);
  const [excerpt, setExcerpt] = useState({ text: source.text, sourceRef: source.sourceRef });
  const [loadingSource, setLoadingSource] = useState(Boolean(conversation?.agentId));
  const dialog = useRef<HTMLDialogElement>(null);
  const note = useRef<HTMLTextAreaElement>(null);
  const [sourceError, setSourceError] = useState(false);
  const [choices, setChoices] = useState<ViewProposal[]>();
  const [correction, setCorrection] = useState(false);
  const [targetSha, setTargetSha] = useState(source.targetSha ?? "");
  const [proposalId, setProposalId] = useState("");
  const [kind, setKind] = useState<"explore" | "deliver">("explore");
  const [title, setTitle] = useState(() => (plain ? plainExcerptText(source.text) : source.text).trim().split(/\r?\n/, 1)[0].slice(0, 100));
  const [error, setError] = useState<{ summary: string; detail: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const existing = choices?.find(p => p.id === proposalId);
  const selectedSha = existing ? source.targetSha ?? existing.targetSha : targetSha.trim() || undefined;

  useEffect(() => {
    const agentId = conversation?.agentId;
    if (!agentId) return;
    let active = true;
    runnerFetchTimeline(agentId, { limit: 60 }).then(result => {
      const entry = (result.entries as Entry[]).slice().reverse().find(item => item.item?.type === "assistant_message" &&
        item.timestamp && typeof item.item.text === "string" && item.item.text.trim());
      if (!active || !entry) return;
      const text = entry.item.text.trim();
      setExcerpt({
        text: text.length > 4000 ? text.slice(0, 3999) + "…" : text,
        sourceRef: formatObjectRef("message", `${entry.sourceAgentId ?? agentId}/${entry.timestamp}`),
      });
      setTitle((plain ? plainExcerptText(text) : text).trim().split(/\r?\n/, 1)[0].slice(0, 100));
    }).catch(() => {
      if (active) setSourceError(true);
    }).finally(() => { if (active) setLoadingSource(false); });
    return () => { active = false; };
  }, [conversation]);

  const savingRef = useRef(false);
  savingRef.current = saving;
  usePhoneBackLayer(true, () => {
    if (savingRef.current) return false;
    close();
  });
  // Close while the dialog is still connected so the browser restores focus.
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  useLayoutEffect(() => {
    note.current?.focus();
  }, [loadingSource]);

  useEffect(() => {
    const controller = new AbortController();
    request("?" + new URLSearchParams({ teamId, laneId }), { signal: controller.signal })
      .then(body => { if (!controller.signal.aborted) setChoices(body.proposals ?? []); })
      .catch(err => {
        if (!controller.signal.aborted) {
          setError(describePromiseError((err as Error).message, { code: (err as PromiseApiError).code, action: "load" }));
        }
      });
    return () => controller.abort();
  }, [teamId, laneId]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!choices || saving || loadingSource || !excerpt.text.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await request("/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          teamId, laneId, ...excerpt,
          kind: existing?.promise?.kind ?? existing?.kind ?? kind,
          targetSha: selectedSha,
          ...(existing ? { proposalId, revision: existing.revision, correction } : { title: title.trim() }),
        }),
      });
      showPinToast(`${correction ? "Correction saved in" : "Captured in"} ${existing?.title ?? title.trim()}`);
      close();
    } catch (err) {
      setError(describePromiseError((err as Error).message, { code: (err as PromiseApiError).code, action: "save" }));
      setSaving(false);
    }
  }

  return (
    <dialog role="dialog" ref={dialog} className="promise-sheet" aria-labelledby="promise-heading"
      onCancel={event => { event.preventDefault(); if (!saving) close(); }}>
      <form onSubmit={submit}>
        <h2 id="promise-heading">Apply to Promise</h2>
        <div><ContextChip teamId={teamId} laneId={laneId} /> <SourceChatChip sourceRef={excerpt.sourceRef} /></div>
        {sourceError && <span role="alert">Could not load the conversation. You can enter a note below.</span>}
        {loadingSource ? <span role="status">Loading conversation…</span> : excerpt.sourceRef.startsWith("message:") || !conversation ? (
          <blockquote tabIndex={0} aria-label="Source excerpt">{plain ? plainExcerptText(excerpt.text) : excerpt.text}</blockquote>
        ) : (
          <label>{conversation.agentId ? `Note from ${conversation.label}` : "Note"}
            <textarea ref={note} required maxLength={4000} value={excerpt.text} disabled={saving}
              onChange={event => setExcerpt({ ...excerpt, text: event.target.value })} />
          </label>
        )}
        {lanes && lanes.length > 1 && (
          <label htmlFor="promise-capture-lane"><span>Lane</span>
            <select id="promise-capture-lane" aria-label="Lane" value={laneId} disabled={saving} onChange={event => {
              setChoices(undefined);
              setError(null);
              setProposalId("");
              setCorrection(false);
              setLaneId(event.target.value);
            }}>
              {lanes.map(lane => <option key={lane.id} value={lane.id}>{lane.name}</option>)}
            </select>
          </label>
        )}
        {!choices && !error && <span role="status">Loading promises…</span>}
        {choices && <>
          <label>{plain ? "Save to" : "Destination"}
            <select value={proposalId} disabled={saving} onChange={e => { setProposalId(e.target.value); setCorrection(false); }}>
              <option value="">New promise</option>
              {choices.map(p => <option key={p.id} value={p.id}>{plain ? p.title : `${p.title} · ${p.id}`}</option>)}
            </select>
          </label>
          {existing && !plain && <span>rev {existing.revision} {selectedSha && <code>{selectedSha}</code>}</span>}
          {existing?.authorizationState === "authorized" && <label>
            <input type="checkbox" checked={correction} disabled={saving} onChange={e => setCorrection(e.target.checked)} />
            Apply as a correction
          </label>}
          {!existing && <>
            <label>Title
              <input required maxLength={200} value={title} disabled={saving} onChange={e => setTitle(e.target.value)} />
            </label>
            {!plain && (
              <label>Target SHA (optional)
                <input value={targetSha} maxLength={64} disabled={saving} onChange={e => setTargetSha(e.target.value)} />
              </label>
            )}
            <fieldset disabled={saving}>
              <legend>Promise type</legend>
              {(["explore", "deliver"] as const).map(value => (
                <label key={value}>
                  <input type="radio" name="kind" checked={kind === value} onChange={() => setKind(value)} />
                  {value === "explore" ? "Explore" : "Deliver"}
                </label>
              ))}
            </fieldset>
          </>}
        </>}
        <span>{plain
          ? (correction ? "Work pauses until you approve the update." : existing ? "Adds a note without changing approval." : "Saves the idea for later. No work starts yet.")
          : (correction ? "Stops work until the new revision is authorized." : existing ? "Adds a note. Authorization stays unchanged." : "Captures the idea without authorizing work.")}</span>
        {error && (
          <div className="promise-error" role="alert" data-testid="promise-error">
            <span>{error.summary}</span>
            {error.detail && (
              <details>
                <summary>Details</summary>
                <code>{error.detail}</code>
              </details>
            )}
          </div>
        )}
        <footer>
          <button type="button" disabled={saving} onClick={close}>Cancel</button>
          <button type="submit" disabled={!choices || saving || loadingSource || !excerpt.text.trim() || (!existing && !title.trim())}>
            {saving ? "Saving…" : correction ? "Save correction" : existing ? "Add note" : "Capture promise"}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
