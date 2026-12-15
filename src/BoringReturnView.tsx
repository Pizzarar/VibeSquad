import { useEffect, useState } from "react";
import { fetchReturnDigest, readReturnLastSeenAt, writeReturnLastSeenAt, type ReturnProject } from "./returnDigest";
import "./boringReturnView.css";

type Props = {
  owner: string;
  projectIds: string[];
  onOpenDecide: (projectId: string) => void;
};

type Snapshot = { project: ReturnProject; generatedAt: string };

function ReturnCard({ project, onOpenDecide }: { project: ReturnProject; onOpenDecide: Props["onOpenDecide"] }) {
  const { status, decisions, playable, changes } = project;
  return (
    <article className="return-card" aria-label={project.name}>
      <header className="return-card-header">
        <div>
          <h2>{project.name}</h2>
          <div className="return-badges">
            {status.held && <span>Held</span>}
            {status.blockedCount > 0 && <span>Blocked · {status.blockedCount}</span>}
            {status.stoppedAtBudget && <span>Stopped at budget</span>}
            {status.posture === "park" && <span>Parked</span>}
            {status.asleep && <span>Asleep</span>}
          </div>
        </div>
        <button type="button" className="return-decide" onClick={() => onOpenDecide(project.projectId)}>
          Decide · {decisions.openCount}
        </button>
      </header>
      <div className="return-card-body">
        <section>
          <h3>Playable results</h3>
          {playable.length ? (
            <ul className="return-playable">
              {playable.map(item => (
                <li key={item.kind === "version" ? item.versionId : item.kind}>
                  {item.href ? <a href={item.href}>{item.label}</a> : <span>{item.label}</span>}
                  {item.kind === "version" && (
                    <small>{item.status === "ready" && item.label !== item.versionId ? item.versionId :
                      item.status === "ready" ? "Ready" : item.status}</small>
                  )}
                </li>
              ))}
            </ul>
          ) : <p>No playable results yet.</p>}
        </section>
        <section>
          <h3>Meaningful changes</h3>
          {changes.length ? changes.map(group => (
            <div key={group.plan ?? ""} className="return-plan">
              <h4 title={group.plan ?? undefined}>{group.plan?.replace(/^docs\/PLAN_/i, "").replace(/\.md$/i, "").replaceAll("_", " ") ?? "Other changes"}</h4>
              <ul>
                {group.entries.map((entry, index) => (
                  <li key={`${entry.at}:${index}`}><small>{entry.kind === "pass" ? "PASS" : "Merged"}</small> {entry.text}</li>
                ))}
              </ul>
            </div>
          )) : <p>No changes since your last visit.</p>}
        </section>
      </div>
      <footer className="return-card-footer">
        {decisions.recentCount > 0 && <span>{decisions.recentCount} new since last visit</span>}
        {!status.budgetTracked && <span>Budget {status.budget}</span>}
      </footer>
    </article>
  );
}

export function BoringReturnView({ owner, projectIds, onOpenDecide }: Props) {
  const projectKey = JSON.stringify(projectIds);
  const [snapshots, setSnapshots] = useState<Snapshot[] | null>(null);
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
    setSnapshots(null);
    setError("");
    setSaved(false);
    void Promise.all(requests).then(digests => {
      if (!controller.signal.aborted) {
        setSnapshots(digests.flatMap(digest => digest.projects.map(project => ({ project, generatedAt: digest.generatedAt }))));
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
    <section className="return-view" aria-labelledby="return-title">
      <header className="return-view-header">
        <h1 id="return-title">While you were away</h1>
        {!!snapshots?.length && (
          <button className="return-mark" type="button" disabled={saved} onClick={markSeen}>
            {saved ? "Marked as seen" : "Mark as seen"}
          </button>
        )}
      </header>
      {error && (
        <p role="alert">
          {error} {!snapshots && <button className="return-mark" type="button" onClick={() => setAttempt(value => value + 1)}>Retry</button>}
        </p>
      )}
      {!snapshots && !error && <p role="status">Loading projects…</p>}
      {snapshots?.length === 0 && <p>No projects to show.</p>}
      <div className="return-grid">
        {snapshots?.map(({ project }) => <ReturnCard key={project.projectId} project={project} onOpenDecide={onOpenDecide} />)}
      </div>
    </section>
  );
}
