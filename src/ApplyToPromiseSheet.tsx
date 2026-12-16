import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { ContextChip, SourceChatChip } from "./ContextChip";
import type { ProposalRecord } from "./proposalsViewTypes";
import { showPinToast } from "./PinIdeas";
import "./applyToPromise.css";

type Source = { teamId: string; laneId: string; sourceRef: string; text: string };
const openEvent = "vs:apply-to-promise";

export function openApplyToPromise(source: Source) {
  const text = source.text.trim();
  window.dispatchEvent(new CustomEvent<Source>(openEvent, {
    detail: { ...source, text: text.length > 4000 ? text.slice(0, 3999) + "…" : text },
  }));
}

export function ApplyToPromiseSheet() {
  const [source, setSource] = useState<Source | null>(null);
  useEffect(() => {
    const open = (event: Event) => setSource((event as CustomEvent<Source>).detail);
    window.addEventListener(openEvent, open);
    return () => window.removeEventListener(openEvent, open);
  }, []);
  return source && <CaptureForm key={source.sourceRef} source={source} close={() => setSource(null)} />;
}

async function request(path: string, init: RequestInit) {
  const response = await fetch("/__vibesquad/proposals" + path, init);
  const body = await response.json();
  if (!response.ok || !body.ok) throw new Error(body.error ?? "Could not access promises.");
  return body;
}

function CaptureForm({ source, close }: { source: Source; close: () => void }) {
  const { teamId, laneId, text } = source;
  const dialog = useRef<HTMLDialogElement>(null);
  const [choices, setChoices] = useState<ProposalRecord[]>();
  const [proposalId, setProposalId] = useState("");
  const [kind, setKind] = useState<"explore" | "deliver">("explore");
  const [title, setTitle] = useState(text.split(/\r?\n/, 1)[0].slice(0, 100));
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const existing = choices?.find(p => p.id === proposalId);

  // Close while the dialog is still connected so the browser restores focus.
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    const controller = new AbortController();
    request("?" + new URLSearchParams({ teamId, laneId }), { signal: controller.signal })
      .then(body => setChoices(body.proposals))
      .catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => {
      controller.abort();
      element.close();
    };
  }, [teamId, laneId]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!choices || saving) return;
    setSaving(true);
    setError("");
    try {
      await request("/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...source,
          kind: existing?.promise?.kind ?? existing?.kind ?? kind,
          ...(existing ? { proposalId } : { title: title.trim() }),
        }),
      });
      showPinToast(`Captured in ${existing?.title ?? title.trim()}`);
      close();
    } catch (err) {
      setError((err as Error).message);
      setSaving(false);
    }
  }

  return (
    <dialog role="dialog" ref={dialog} className="promise-sheet" aria-labelledby="promise-heading"
      onCancel={event => { event.preventDefault(); if (!saving) close(); }}>
      <form onSubmit={submit}>
        <h2 id="promise-heading">Apply to Promise</h2>
        <div><ContextChip teamId={teamId} laneId={laneId} /> <SourceChatChip sourceRef={source.sourceRef} /></div>
        <blockquote tabIndex={0} aria-label="Source excerpt">{text}</blockquote>
        {!choices && !error && <span role="status">Loading promises…</span>}
        {choices && <>
          <label>Destination
            <select value={proposalId} disabled={saving} onChange={e => setProposalId(e.target.value)}>
              <option value="">New promise</option>
              {choices.map(p => <option key={p.id} value={p.id}>{p.title} · {p.id}</option>)}
            </select>
          </label>
          {!existing && <>
            <label>Title
              <input required maxLength={200} value={title} disabled={saving} onChange={e => setTitle(e.target.value)} />
            </label>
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
        <span>{existing ? "Adds a note. Authorization stays unchanged." : "Captures the idea without authorizing work."}</span>
        {error && <span role="alert">{error}</span>}
        <footer>
          <button type="button" disabled={saving} onClick={close}>Cancel</button>
          <button type="submit" disabled={!choices || saving || (!existing && !title.trim())}>
            {saving ? "Saving…" : existing ? "Add note" : "Capture promise"}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
