import { useEffect, useId, useRef, useState } from "react";
import { fetchLeaveDigest, localQuietHours, type LeaveDigest, type LeaveProject } from "./leaveDigest";
import { getTeams, saveKeepBuilding, saveTeamDirection, useTeams, type TeamDirection } from "./teams";
import { useSkin } from "./useSkin";
import "./boringLeaveSheet.css";

function Options<T extends string>({ name, choices, value, onChange }: {
  name: string;
  choices: readonly T[];
  value: T | null | undefined;
  onChange: (value: T) => void;
}) {
  return <label>
    {name}
    <select value={value ?? ""} onChange={event => {
      const next = choices.find(choice => choice === event.currentTarget.value);
      if (next) onChange(next);
    }}>
      <option value="" disabled>Not set</option>
      {choices.map(choice => <option key={choice} value={choice}>{choice[0].toUpperCase() + choice.slice(1)}</option>)}
    </select>
  </label>;
}

function countLabel(count: number, singular: string) {
  return count + " " + singular + (count === 1 ? "" : "s");
}

function LeaveProjectCard({ project }: { project: LeaveProject }) {
  const headingId = useId();
  const plain = useSkin();
  const nothing = plain ? "Nobody is working here and no plan is approved." : "No live leads or authorized proposals.";
  useTeams();
  const registered = getTeams().find(team => team.id === project.id);
  const direction = registered ? registered.direction : project.direction;
  const saving = useRef(false);
  const [keepBuilding, setKeepBuilding] = useState(project.keepBuilding);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const blocks = project.lanes.flatMap(lane => lane.plans.flatMap(plan =>
    plan.blocks.map(block => ({ ...block, key: [lane.id, plan.path, block.id].join("/") }))));

  const proposalCount = project.lanes.reduce((count, lane) => count + lane.proposals.length, 0);
  const workSummary = project.lanes.length ? [
    countLabel(project.lanes.length, plain ? "area" : "lane"),
    proposalCount > 0 && countLabel(proposalCount, plain ? "approved plan" : "authorized proposal"),
    countLabel(blocks.length, plain ? "open step" : "remaining block"),
  ].filter(Boolean).join(" · ") : nothing;
  const capSummary = Array.isArray(project.spendCap)
    ? countLabel(project.spendCap.length, plain ? "spending limit" : "proposal cap") : project.spendLabel;
  const spendSummary = [capSummary && "Max spend: " + capSummary, project.recordedSpendLabel].filter(Boolean).join(" · ");

  async function save(patch: TeamDirection | boolean) {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      if (typeof patch === "boolean") {
        await saveKeepBuilding(project.id, patch);
        setKeepBuilding(patch);
        return;
      }
      const current = getTeams().find(team => team.id === project.id);
      const latest = current ? current.direction : project.direction;
      const { priority, autonomy, hold, releaseFreeze, polishStopped } = latest ?? {};
      await saveTeamDirection(project.id, {
        ...(priority && { priority }), ...(autonomy && { autonomy }), ...(hold !== undefined && { hold }),
        ...(releaseFreeze && { releaseFreeze }), ...(polishStopped !== undefined && { polishStopped }), ...patch,
      });
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not save direction.");
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  return <article className="leave-project" aria-labelledby={headingId}>
    <header>
      <h3 id={headingId}>{project.name}</h3>
      <fieldset className="leave-settings" aria-label={project.name + " direction"} disabled={busy}>
        <Options name="Priority" choices={["push", "maintain", "park"]} value={direction?.priority}
          onChange={priority => void save({ priority })} />
        <Options name="Autonomy" choices={["explore", "build", "health", "leave"]} value={direction?.autonomy}
          onChange={autonomy => void save({ autonomy })} />
        <button type="button" aria-pressed={!!direction?.hold} onClick={() => void save({
          hold: direction?.hold ? null : { at: new Date().toISOString(), by: "owner" },
        })}>{direction?.hold ? "Release hold" : "Hold here"}</button>
      </fieldset>
    </header>
    <div className="leave-overnight">
      <label>
        <input type="checkbox" checked={!!keepBuilding} disabled={busy || keepBuilding == null}
          onChange={event => void save(event.currentTarget.checked)} />
        Keep building while I'm away
      </label>
      {keepBuilding != null && !direction?.autonomy && <span>Turning on sets autonomy to Build.</span>}
    </div>
    {error && <p role="alert">{error}</p>}
    <details className="leave-details">
      <summary>
        <strong>Details</strong> <span>{workSummary}</span>
        {spendSummary && <span className="leave-spend-summary"> · {spendSummary}</span>}
      </summary>
      <div className="leave-columns">
        <section>
          <h4>{plain ? "Approved work" : "Authorized work"}</h4>
          {!project.lanes.length && <p>{nothing}</p>}
          {project.lanes.map(lane => <div className="leave-lane" key={lane.id}>
            <strong>{lane.name}</strong>
            {!!lane.leads.length && <p>Lead · {lane.leads.map(lead => lead.name).join(", ")}</p>}
            {!!lane.leads.length && !lane.plans.length && <p>No active plan found.</p>}
            {lane.plans.map(plan => <div key={plan.path}>
              <p title={plan.path}>{plan.title}</p>
              {plan.blocks.length ? <ul>{plan.blocks.map(block => <li key={block.id}>{block.title}</li>)}</ul>
                : <p>{plain ? "No steps left." : "No remaining blocks recorded."}</p>}
            </div>)}
            {lane.proposals.map(proposal => <div key={proposal.id} className="leave-proposal">
              <p><strong>{proposal.title}</strong> · {plain ? "Approved" : "Authorized"}{proposal.promise && " to " + proposal.promise.kind}</p>
              {proposal.promise && <p>{[
                proposal.running && "Running", proposal.held && "Held",
              ].filter(Boolean).join(" · ") || "Not running"}</p>}
              {proposal.promise?.acceptanceScene && <p>Acceptance · {proposal.promise.acceptanceScene}</p>}
              {proposal.promise?.completionCondition && <p>Completion · {proposal.promise.completionCondition}</p>}
            </div>)}
          </div>)}
        </section>
        <section>
          <h4>Likely stopping points</h4>
          {blocks.length ? <dl>{blocks.map(block => <div key={block.key}>
            <dt>{block.title}</dt><dd>{block.nextGate ?? (plain ? "No stopping point set" : "No gate recorded")}</dd>
          </div>)}</dl> : <p>{plain ? "No stopping points set." : "No block gates recorded."}</p>}
        </section>
        <section>
          <h4>Max spend</h4>
          {Array.isArray(project.spendCap) ? <dl>{project.spendCap.map(cap => <div key={cap.laneId + "/" + cap.proposalId}>
            <dt>{cap.title}</dt><dd>{cap.label}</dd>
          </div>)}</dl> : <p>{project.spendLabel}</p>}
          {project.recordedSpendLabel && <p>{project.recordedSpendLabel}</p>}
        </section>
      </div>
    </details>
  </article>;
}

export function BoringLeaveSheet({ project, onClose }: { project?: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [digest, setDigest] = useState<LeaveDigest>();
  const projects = digest?.projects;
  const plain = useSkin();
  const [error, setError] = useState("");

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setDigest(undefined);
    setError("");
    void fetchLeaveDigest({ project, signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setDigest(data); })
      .catch(error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [project]);

  function close() {
    dialog.current?.close();
    onClose();
  }

  return <dialog ref={dialog} className="leave-sheet" aria-labelledby="leave-sheet-title" onCancel={event => {
    event.preventDefault();
    close();
  }} onClick={event => {
    if (event.target !== event.currentTarget) return;
    const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
    if (event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom) close();
  }}>
    <header className="leave-sheet-header">
      <h2 id="leave-sheet-title">Before you leave</h2>
      <button type="button" onClick={close} autoFocus>Close</button>
    </header>
    <div className="leave-sheet-body">
      {error && <p role="alert">{error}</p>}
      {!error && !projects && <p role="status">{plain ? "Loading projects…" : "Loading authorized work…"}</p>}
      {projects?.length === 0 && <p>No projects found.</p>}
      {digest && !!projects?.length && <div className="leave-window">
        <span>{localQuietHours(digest.quietHours)}</span>
        <span>{digest.autonomyLive ? (plain ? "Agents can work on their own" : "Autonomy live") : plain ? "Agents cannot work on their own yet. Quiet hours still apply." : "Autonomy not live yet · Quiet hours apply separately"}</span>
      </div>}
      {digest?.studioBudget && <p>{digest.studioBudget}</p>}
      {projects?.map(item => <LeaveProjectCard key={item.id} project={item} />)}
    </div>
  </dialog>;
}
