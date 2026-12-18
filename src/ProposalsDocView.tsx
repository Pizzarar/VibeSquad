import { messageSource } from "./contextChipLogic";
import { SourceChatChip } from "./ContextChip";
import { useEffect, useState, type FormEvent } from "react";
import { refreshLaneStages } from "./LaneStageBadges";
import type { DocDiff, LaneProposals, LaneProposalStage, LessonEntry, ProposalRecord } from "./proposalsViewTypes";
import { buildEligible, DEFAULT_PROPOSAL_VIEW_MODE, filterProposalsForView, getAuthBadgeInfo, parsePresentationDefaults, summarizeDocDiff,
  type ProposalViewMode, type ViewProposal } from "./proposalsViewLogic";

type Target = { lane: string; team?: string };

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/__vibesquad/${path}`, init);
  const body = await response.json();
  if (!response.ok || !body.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
  return body;
}

function post<T>(path: string, body: object) {
  return request<T>(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function docQuery(lane: string, team?: string) {
  return new URLSearchParams(team ? { lane, team } : { lane });
}

export function SinceLastRead({ lane, team, doc, generation = 0 }: Target & {
  doc: "brief" | "proposals";
  generation?: number;
}) {
  const [open, setOpen] = useState(false);
  const [diff, setDiff] = useState<DocDiff>();
  const [error, setError] = useState("");
  const [marking, setMarking] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const query = docQuery(lane, team);
    query.set("doc", doc);
    setDiff(undefined);
    setError("");
    request<DocDiff>(`doc-diff?${query}`, { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) setDiff(value); })
      .catch((e: Error) => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [doc, generation, lane, open, refresh, team]);

  const markRead = async () => {
    setMarking(true);
    setError("");
    try {
      await post("doc-diff/mark-read", { lane, team, doc });
      setDiff(undefined);
      setRefresh((value) => value + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setMarking(false);
    }
  };

  const result = diff && summarizeDocDiff(diff);
  return (
    <div>
      <button type="button" className="btn ghost" aria-expanded={open} onClick={() => setOpen(!open)}>Since last read</button>
      {open && (
        <section aria-label="Since last read" style={{ maxHeight: 260, overflow: "auto" }}>
          <button type="button" className="btn ghost" disabled={!diff || marking} onClick={() => void markRead()}>
            {marking ? "Marking…" : "Mark read"}
          </button>
          {error && <p role="alert">{error}</p>}
          {result ? (
            <>
              <p role="status">{result.summary}</p>
              {result.truncated && <p className="muted">The saved diff is truncated.</p>}
              {!!result.entries.length && <ul>{result.entries.map((entry, index) => <li key={index}>{entry}</li>)}</ul>}
              {!!result.lines.length && (
                <details open={doc === "brief"}>
                  <summary>Line changes</summary>
                  <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{result.lines.join("\n")}</pre>
                </details>
              )}
            </>
          ) : !error && <p role="status">Loading changes…</p>}
        </section>
      )}
    </div>
  );
}

const MODES: Record<ProposalViewMode, string> = {
  all: "All",
  "today-vs-proposed": "Today vs Proposed",
  "open-assumptions": "Open Assumptions",
  "open-dissent": "Open Dissent",
  compact: "Compact",
  authorized: "Authorized",
};

const STAGES: Record<LaneProposalStage, string> = {
  captured: "Captured", exploring: "Exploring", authorized: "Authorized",
};

type RecordKind = "proposal" | "comparison" | "assumption" | "dissent";
type Field = { key: string; label: string; maxLength?: number; required?: boolean; options?: string[] };
const FIELDS: Record<RecordKind, Field[]> = {
  proposal: [{ key: "title", label: "Title", maxLength: 200, required: true },
    { key: "summary", label: "Summary", maxLength: 4000 }],
  comparison: [{ key: "label", label: "Label", maxLength: 200, required: true },
    { key: "today", label: "Today", maxLength: 4000, required: true },
    { key: "proposed", label: "Proposed", maxLength: 4000, required: true },
    { key: "impact", label: "Impact", maxLength: 1000 }],
  assumption: [{ key: "text", label: "Assumption", maxLength: 2000, required: true },
    { key: "status", label: "Status", options: ["unverified", "verified", "invalidated"] },
    { key: "evidence", label: "Evidence", maxLength: 4000 }],
  dissent: [{ key: "position", label: "Position", maxLength: 1000, required: true },
    { key: "rationale", label: "Rationale", maxLength: 4000, required: true },
    { key: "status", label: "Status", options: ["open", "addressed", "overruled"] },
    { key: "resolution", label: "Resolution", maxLength: 4000 }],
};

type Edit = {
  kind: RecordKind;
  id?: string;
  proposalId?: string;
  original: Record<string, string>;
  values: Record<string, string>;
};

function editPatch(edit: Edit) {
  return Object.fromEntries(Object.entries(edit.values).filter(([key, value]) => value.trim() !== edit.original[key]));
}

type ProposalResponse = { proposals: ViewProposal[]; stage: LaneProposalStage };
type MutationResponse = { doc: LaneProposals; stage?: LaneProposalStage };

export function ProposalsDocView({ lane, team, owner, initialMode, onDirtyChange }: Target & {
  owner: boolean;
  initialMode?: ProposalViewMode;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const [data, setData] = useState<ProposalResponse>();
  const [mode, setMode] = useState<ProposalViewMode | undefined>(initialMode);
  const [defaultMode, setDefaultMode] = useState<ProposalViewMode>(DEFAULT_PROPOSAL_VIEW_MODE);
  const [edit, setEdit] = useState<Edit>();
  const [expandedCompact, setExpandedCompact] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const init = { signal: controller.signal };
    request<ProposalResponse>(`proposals?${docQuery(lane, team)}`, init)
      .then((value) => { if (!controller.signal.aborted) setData(value); })
      .catch((e: Error) => { if (!controller.signal.aborted) setError(e.message); });
    request<{ lessons: LessonEntry[] }>("lessons?category=presentation", init)
      .then(({ lessons }) => {
        if (!controller.signal.aborted) setDefaultMode(parsePresentationDefaults(lessons));
      })
      .catch(() => {}); // Keep the current default when lessons cannot be loaded.
    return () => controller.abort();
  }, [lane, team]);

  const startEdit = (kind: RecordKind, proposalId?: string, record?: { id: string } & object) => {
    const original = Object.fromEntries(FIELDS[kind].map(({ key, options }) => {
      const value = (record as Record<string, unknown> | undefined)?.[key];
      return [key, typeof value === "string" ? value : options?.[0] ?? ""];
    }));
    setEdit({ kind, id: record?.id, proposalId, original, values: original });
  };

  const mutate = async (path: string, payload: object) => {
    setBusy(true);
    setError("");
    try {
      const { doc, stage } = await post<MutationResponse>(path, { lane, team, ...payload });
      const proposals = doc.proposals.map((proposal) => ({ ...proposal, authorizationState: getAuthBadgeInfo(proposal).state }));
      setData({ proposals, stage: stage ?? (proposals.some((p) => p.promise && buildEligible(p) && p.authorizationState === "authorized")
        ? "authorized" : "exploring") });
      setGeneration((value) => value + 1);
      refreshLaneStages();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!edit || busy) return;
    const patch = editPatch(edit);
    if (!Object.keys(patch).length) return;
    const saved = await mutate("proposals", {
      action: `upsert-${edit.kind}`, proposalId: edit.proposalId, patch: { ...patch, id: edit.id },
    });
    if (saved) {
      setEdit(undefined);
      onDirtyChange(false);
    }
  };

  const changeAuthorization = async (proposal: ViewProposal, revoke: boolean) => {
    if (!owner || busy || edit || !buildEligible(proposal)) return;
    if (revoke) {
      await mutate("proposals/revoke-authorization", { proposalId: proposal.id });
    } else if (proposal.promise && proposal.authorizationState !== "authorized") {
      if (proposal.targetSha) {
        await mutate("proposals/authorize", { proposalId: proposal.id, revision: proposal.revision, targetSha: proposal.targetSha });
      } else {
        await mutate("proposals/authorize", { proposalId: proposal.id, revision: proposal.revision });
      }
    }
  };

  const showAll = () => setMode("all");
  const currentMode = mode ?? defaultMode;
  const compactDetails = currentMode === "compact" ? new Map(filterProposalsForView(
    (data?.proposals ?? []).filter(({ id }) => expandedCompact.has(id)), "all",
  ).map((proposal) => [proposal.id, proposal] as const)) : undefined;
  const visible = filterProposalsForView(data?.proposals ?? [], currentMode)
    .map((proposal) => compactDetails?.get(proposal.id) ?? proposal);
  const toggleCompact = (id: string) => setExpandedCompact((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const editButton = (label: string, kind: RecordKind, proposalId?: string, record?: { id: string } & object) =>
    <button type="button" className="btn ghost" disabled={busy || !!edit} onClick={() => startEdit(kind, proposalId, record)}>{label}</button>;

  const editor = edit && (
    <form onSubmit={saveEdit} aria-label={`Edit ${edit.kind}`}>
      <fieldset disabled={busy} style={{ display: "grid", gap: 6 }}>
        <legend>{edit.id ? "Edit" : "Add"} {edit.kind}</legend>
        {FIELDS[edit.kind].map(({ key, label, maxLength, options, required }, index) => {
          const update = (value: string) => {
            const next = { ...edit, values: { ...edit.values, [key]: value } };
            setEdit(next);
            onDirtyChange(Object.keys(editPatch(next)).length > 0);
          };
          return (
            <label key={key} style={{ display: "grid" }}>
              {label}
              {options ? (
                <select value={edit.values[key]} onChange={(event) => update(event.target.value)}>
                  {options.map((option) => <option key={option} disabled={!owner && option === "overruled"}>{option}</option>)}
                </select>
              ) : (
                <textarea autoFocus={index === 0} rows={maxLength === 200 ? 1 : 2} value={edit.values[key]} maxLength={maxLength}
                  required={required} onChange={(event) => update(event.target.value)} />
              )}
            </label>
          );
        })}
        <div>
          <button type="submit" className="btn ok" disabled={!Object.keys(editPatch(edit)).length}>Save changes</button>
          <button type="button" className="btn ghost" onClick={() => { setEdit(undefined); onDirtyChange(false); }}>Cancel edit</button>
        </div>
      </fieldset>
    </form>
  );
  return (
    <section aria-label="Proposals">
      {data && <p>Stage <strong>{STAGES[data.stage]}</strong>
        {data.stage === "exploring" && " · No promise is authorized for build yet."}
      </p>}
      <div className="proposal-view-filters" role="group" aria-label="Proposal view" style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
        {(Object.keys(MODES) as ProposalViewMode[]).map((view) => (
          <button key={view} type="button" className={`btn ghost${currentMode === view ? " active" : ""}`}
            aria-pressed={currentMode === view} onClick={() => setMode(view)}>{MODES[view]}</button>
        ))}
      </div>
      {owner && <SinceLastRead lane={lane} team={team} doc="proposals" generation={generation} />}
      {error && <p role="alert">{error}</p>}
      {!data && !error && <p role="status">Loading proposals…</p>}
      {data && (currentMode === "all" || currentMode === "compact") && editButton("Add proposal", "proposal")}
      {!visible.some(({ id }) => id === edit?.proposalId) && editor}
      {data && !visible.length && (currentMode === "authorized" ? (
        <p>No complete promises are authorized for build.{" "}
          <button type="button" className="btn ghost" onClick={showAll}>Show all proposals</button>
        </p>
      ) : (
        <p className="muted">{currentMode === "all" || currentMode === "compact" ? "No proposals yet." : "No proposals match this view."}</p>
      ))}
      {visible.map(({ id, title, status, revision, auth, comparisons, assumptions, dissents, details, counts }) => (
        <article key={id} style={{ borderTop: "1px solid var(--border)", paddingBlock: 8, overflowWrap: "anywhere" }}>
          <h3>{title}</h3>
          {currentMode === "compact" && <button type="button" className="btn ghost" aria-expanded={!!details} onClick={() => toggleCompact(id)}>
            {details ? "Hide details" : "Show details"}
          </button>}
          <p>{status} · rev {revision} · Authorization <strong className={auth.tone}>{auth.label}</strong></p>
          {details && !details.promise && buildEligible(details) && (owner || auth.state === "authorized") && (
            <p className="muted">{owner ? "Ask this lane’s Brainstorm to fill in the promise terms." :
              "This proposal needs complete promise terms before it can build."}</p>
          )}
          {edit?.proposalId === id && editor}
          {currentMode === "compact" && <p>{counts.comparisons} comparisons · {counts.assumptions} assumptions · {counts.dissents} dissents</p>}
          {details && (
            <>
              <p style={{ whiteSpace: "pre-wrap" }}>{details.summary}</p>
              {details.targetSha && <p>Target <code>{details.targetSha}</code></p>}
              {details.corrections?.map(c => <p key={c.revision}>Correction (rev {c.revision}) · {c.text}</p>)}
              {!!details.sourceRefs?.length && <details>
                <summary>Captured notes · {details.sourceRefs.length}</summary>
                {details.sourceRefs.map(({ sourceRef, text }, index) => (
                  <blockquote key={index} style={{ whiteSpace: "pre-wrap" }}>{text}<br />{messageSource(sourceRef) ? <SourceChatChip sourceRef={sourceRef} /> : <small>{sourceRef}</small>}</blockquote>
                ))}
              </details>}
              {!!details.refs.length && <p>References {details.refs.join(", ")}</p>}
              {editButton("Edit proposal", "proposal", id, details)}
              {owner && <div>
                <button type="button" className="btn ok proposal-authorize" disabled={busy || !!edit || !details.promise || !buildEligible(details) || auth.state === "authorized"}
                  onClick={() => void changeAuthorization(details, false)}>Authorize build (rev {revision})</button>
                <button type="button" className="btn ghost" disabled={busy || !!edit || !buildEligible(details) || (auth.state !== "authorized" && auth.state !== "stale")}
                  onClick={() => void changeAuthorization(details, true)}>Revoke</button>
              </div>}
            </>
          )}
          {(details || comparisons.length > 0) && <section>
            <h4>Today vs Proposed</h4>
            {comparisons.map((item) => <div key={item.id}>
              <strong>{item.label}</strong>
              <dl style={{ whiteSpace: "pre-wrap" }}>
                <dt>Today {item.todayVersionId && <code>{item.todayVersionId}</code>}</dt><dd>{item.today}</dd>
                <dt>Proposed {item.proposedVersionId && <code>{item.proposedVersionId}</code>}</dt><dd>{item.proposed}</dd>
                {item.impact && <><dt>Impact</dt><dd>{item.impact}</dd></>}
              </dl>
              {editButton("Edit comparison", "comparison", id, item)}
            </div>)}
            {details && editButton("Add comparison", "comparison", id)}
          </section>}
          {(details || assumptions.length > 0) && <section>
            <h4>Assumptions</h4>
            {assumptions.map((item) => <div key={item.id}>
              <p>{item.text} · {item.status} {item.versionId && <code>{item.versionId}</code>}</p>
              {item.evidence && <p>Evidence {item.evidence}</p>}
              {editButton("Edit assumption", "assumption", id, item)}
            </div>)}
            {details && editButton("Add assumption", "assumption", id)}
          </section>}
          {(details || dissents.length > 0) && <section>
            <h4>Dissent</h4>
            {dissents.map((item) => <div key={item.id}>
              <p>{item.position} · {item.status} · {item.author.id}</p>
              <p>{item.rationale}</p>
              {item.resolution && <p>Resolution {item.resolution}</p>}
              {editButton("Edit dissent", "dissent", id, item)}
            </div>)}
            {details && editButton("Add dissent", "dissent", id)}
          </section>}
        </article>
      ))}
    </section>
  );
}
