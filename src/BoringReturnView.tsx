import { useEffect, useState } from "react";
import { fetchReturnDigest, readReturnLastSeenAt, writeReturnLastSeenAt, type ReturnProject, type ReturnRegistryFault } from "./returnDigest";
import { useSkin } from "./useSkin";
import "./boringReturnView.css";

type Props = {
  owner: string;
  titleId?: string;
  onClose?: () => void;
  projectIds: string[];
  onOpenDecide: (projectId: string) => void;
  onOpenProject: (projectId: string) => void;
};

type Snapshot = { project: ReturnProject; generatedAt: string };

function planHeading(plan: string | null) {
  if (!plan) return "Other changes";
  const heading = plan.replace(/^docs\/PLAN_/i, "").replace(/\.md$/i, "").replaceAll("_", " ");
  return heading === heading.toUpperCase()
    ? heading.toLowerCase().replace(/(^|[ -])([a-z])/g, (_match, separator, letter) => separator + letter.toUpperCase())
    : heading;
}

export const RETURN_PLAYABLE_VISIBLE = 3;
export const RETURN_CHANGES_VISIBLE = 4;

function countLabel(count: number, singular: string) {
  return count + " " + singular + (count === 1 ? "" : "s");
}

function MoreToggle({ expanded, hidden, noun, onToggle }: { expanded: boolean; hidden: number; noun: string; onToggle: () => void }) {
  return (
    <button type="button" className="return-more" aria-expanded={expanded} onClick={onToggle}>
      {expanded ? `▾ Show fewer ${noun}` : `▸ +${hidden} more ${noun}`}
    </button>
  );
}

function ReturnCard({ project, onOpenDecide, onOpenProject }: { project: ReturnProject } & Pick<Props, "onOpenDecide" | "onOpenProject">) {
  const { status, decisions, playable, changes } = project;
  const plain = useSkin();
  const [showAllPlayable, setShowAllPlayable] = useState(false);
  const [showAllChanges, setShowAllChanges] = useState(false);
  const changeCount = changes.reduce((count, group) => count + group.entries.length, 0);
  const hiddenPlayable = Math.max(0, playable.length - RETURN_PLAYABLE_VISIBLE);
  const hiddenChanges = Math.max(0, changeCount - RETURN_CHANGES_VISIBLE);
  const shownPlayable = showAllPlayable ? playable : playable.slice(0, RETURN_PLAYABLE_VISIBLE);
  let changeBudget = showAllChanges ? Infinity : RETURN_CHANGES_VISIBLE;
  const shownChanges = changes.map(group => {
    const entries = group.entries.slice(0, Math.max(0, changeBudget));
    changeBudget -= entries.length;
    return { group, entries };
  }).filter(item => item.entries.length > 0);
  const summary = [
    playable.length ? countLabel(playable.length, "playable result") : "No playable results",
    changeCount ? countLabel(changeCount, "change") : "No changes",
  ].join(" · ");
  return (
    <article className="return-card" aria-label={project.name}>
      <header className="return-card-header">
        <div>
          <h2>
            <button type="button" className="return-project" onClick={() => onOpenProject(project.projectId)}>{project.name}</button>
          </h2>
          <div className="return-badges">
            {status.keptBuildingOvernight && <span title="Quiet hours exemption was on during this period">Kept building overnight</span>}
            {status.held && <span className="return-badge-attention">Held</span>}
            {status.blockedCount > 0 && <span className="return-badge-error">Blocked · {status.blockedCount}</span>}
            {status.stoppedAtBudget && <span className="return-badge-error">Stopped at budget</span>}
            {status.posture === "park" && <span>Parked</span>}
            {status.asleep && <span>Asleep</span>}
          </div>
        </div>
        <button type="button" className={decisions.openCount > 0 ? "return-decide return-decide-primary" : "return-decide"} onClick={() => onOpenDecide(project.projectId)}>
          Decide · {decisions.openCount}
        </button>
      </header>
      <details className="return-details" data-testid={`return-details-${project.projectId}`}>
      <summary><strong>Details</strong> <span>{summary}</span></summary>
      <div className="return-card-body">
        <section>
          <h3>Playable results</h3>
          {playable.length ? (
            <ul className="return-playable">
              {shownPlayable.map(item => {
                const external = item.href && /^https?:/i.test(item.href);
                const versionId = item.kind === "version" ? item.versionId : undefined;
                const label = item.label === versionId ? "Playable version" : item.label;
                return (
                  <li key={versionId ?? item.kind}>
                    {item.href ? (
                      <a href={item.href} title={versionId} target={external ? "_blank" : undefined}
                        rel={external ? "noopener noreferrer" : undefined}>{label}</a>
                    ) : <span title={versionId}>{label}</span>}
                    {item.kind === "version" && (
                      <small title={versionId}>{item.status === "ready" ? "Ready" : item.status}</small>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : <p>No playable results yet.</p>}
          {hiddenPlayable > 0 && <MoreToggle expanded={showAllPlayable} hidden={hiddenPlayable} noun="results" onToggle={() => setShowAllPlayable(value => !value)} />}
        </section>
        <section>
          <h3>Meaningful changes</h3>
          {changes.length ? shownChanges.map(({ group, entries }) => (
            <div key={group.plan ?? ""} className="return-plan">
              <h4 title={group.plan ?? undefined}>{planHeading(group.plan)}</h4>
              <ul>
                {entries.map((entry, index) => {
                  const passed = entry.kind === "pass";
                  return (
                    <li key={`${entry.at}:${index}`}>
                      <small className={passed ? "return-change-pass" : "return-change-merge"}>
                        {plain ? (passed ? "Checked" : "Added") : passed ? "PASS" : "Merged"}
                      </small>
                      <span>{entry.text}</span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )) : <p>No changes since your last visit.</p>}
          {hiddenChanges > 0 && <MoreToggle expanded={showAllChanges} hidden={hiddenChanges} noun="changes" onToggle={() => setShowAllChanges(value => !value)} />}
        </section>
      </div>
      </details>
      {(decisions.recentCount > 0 || status.budget) && (
        <footer className="return-card-footer">
          {decisions.recentCount > 0 && (
            <span>{decisions.recentCount} new {decisions.recentCount === 1 ? "decision" : "decisions"} since last visit</span>
          )}
          {status.budget && <span>{status.budgetTracked ? status.budget : "Budget " + status.budget}</span>}
        </footer>
      )}
    </article>
  );
}

export function BoringReturnView({ owner, titleId = "return-title", projectIds, onOpenDecide, onOpenProject, onClose }: Props) {
  const projectKey = JSON.stringify(projectIds);
  const [result, setResult] = useState<{ snapshots: Snapshot[]; studioBudget: string | null; registryFault: ReturnRegistryFault | null } | null>(null);
  const snapshots = result?.snapshots;
  const plain = useSkin();
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const projects: string[] = JSON.parse(projectKey);
    const watermarks = projects.map(project => ({ project, since: readReturnLastSeenAt(owner, project) }));
    const requests = watermarks.some(item => item.since)
      ? watermarks.map(item => fetchReturnDigest({ ...item, signal: controller.signal }))
      : [fetchReturnDigest({ signal: controller.signal })];
    setResult(null);
    setError("");
    setSaved(false);
    void Promise.all(requests).then(digests => {
      if (!controller.signal.aborted) {
        setResult({
          snapshots: digests.flatMap(digest => digest.projects.map(project => ({ project, generatedAt: digest.generatedAt }))),
          studioBudget: digests.reduce<typeof digests[number] | undefined>((latest, digest) =>
            !latest || digest.generatedAt > latest.generatedAt ? digest : latest, undefined)?.studioBudget ?? null,
          // A whole-registry fault is one card however many per-project digests carry it.
          registryFault: digests.find(digest => digest.registryFault)?.registryFault ?? null,
        });
      }
    }).catch(() => {
      if (!controller.signal.aborted) setError("Couldn’t load the return digest.");
    });
    return () => controller.abort();
  }, [owner, projectKey, attempt]);

  function markSeen() {
    if (!snapshots) return;
    const results = snapshots.map(({ project, generatedAt }) => writeReturnLastSeenAt(owner, project.projectId, generatedAt));
    const success = results.every(Boolean);
    setSaved(success);
    setError(success ? "" : "Couldn’t save your last seen time.");
  }

  return (
    <section className="return-view" aria-labelledby={titleId}>
      <header className="return-view-header">
        <h1 id={titleId}>While you were away</h1>
        <div className="return-view-actions">
          {!!snapshots?.length && <button className="return-mark" type="button" disabled={saved} onClick={markSeen}>
            {saved ? "Marked as seen" : "Mark as seen"}
          </button>}
          {onClose && <button className="return-mark" type="button" onClick={onClose} autoFocus>Close</button>}
        </div>
      </header>
      {result?.registryFault && (
        <div className="return-registry-fault" role="alert">
          <strong>{result.registryFault.title}</strong>
          <p>{result.registryFault.text}</p>
        </div>
      )}
      {result?.studioBudget && <p>{result.studioBudget}</p>}
      {error && (
        <p role="alert">
          {plain && !snapshots ? "Could not load what changed while you were away." : error} {!snapshots && <button className="return-mark" type="button" onClick={() => setAttempt(value => value + 1)}>Retry</button>}
        </p>
      )}
      {!snapshots && !error && <p role="status">Loading projects…</p>}
      {snapshots?.length === 0 && <p>No projects to show.</p>}
      <div className="return-grid">
        {snapshots?.map(({ project }) => <ReturnCard key={project.projectId} project={project} onOpenDecide={onOpenDecide} onOpenProject={onOpenProject} />)}
      </div>
    </section>
  );
}
