import { useEffect, useRef, useState } from "react";
import { useOpenDecisions } from "./BoringDecisionDesk";
import {
  buildHomePortfolio, isHomeLandingEnabled, readTryHistory, recordTryVisit,
  rememberUndatedResults, saveTryHistory, setHomeLandingEnabled, type HomeTryRow,
} from "./homePortfolio";
import { fetchReturnDigest, type ReturnDigest } from "./returnDigest";
import type { TeamView } from "./teams";
import "./boringHome.css";

type Props = {
  owner: string;
  views: readonly TeamView[];
  now: number;
  onOpenDecide: (projectId: string) => void;
  onOpenProject: (projectId: string) => void;
};

export function BoringHome({ owner, views, now, onOpenDecide, onOpenProject }: Props) {
  const decisions = useOpenDecisions();
  const [digest, setDigest] = useState<ReturnDigest | null>(null);
  const [history, setHistory] = useState(() => readTryHistory(owner));
  const [landing, setLanding] = useState(isHomeLandingEnabled);
  const [error, setError] = useState(false);
  const [request, setRequest] = useState(0);
  const restoredFocus = useRef<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    fetchReturnDigest({ portfolio: true, signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      setHistory(current => rememberUndatedResults(result, current, Date.now()));
      setDigest(result);
    }).catch(() => {
      if (!controller.signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [request]);
  useEffect(() => saveTryHistory(owner, history), [owner, history]);

  const running = new Set(views.filter(view => view.running > 0).map(view => view.team.id));
  const { decide, active, discovery, watch } = buildHomePortfolio(digest, decisions, history, now, running);
  const record = (row: HomeTryRow, action: "openedAt" | "restoredAt") =>
    setHistory(current => recordTryVisit(current, row.id, action, Date.now()));
  const projectButton = (id: string, name: string) =>
    <button type="button" className="home-project-link" onClick={() => onOpenProject(id)}>{name}</button>;

  return (
    <div className="home-portfolio" data-testid="boring-home-view">
      <header className="home-header">
        <h1>Home</h1>
        <label className="home-landing">
          <input type="checkbox" checked={landing} onChange={event => {
            setHomeLandingEnabled(event.currentTarget.checked);
            setLanding(isHomeLandingEnabled());
          }} />
          Open Home on launch
        </label>
      </header>
      {error && <p className="home-message" role="alert">Could not load playable results or project status.{" "}
        <button type="button" className="home-action" onClick={() => setRequest(value => value + 1)}>Retry</button>
      </p>}
      <div className="home-columns">
        <section className="home-column" aria-labelledby="home-decide">
          <h2 id="home-decide">Decide</h2>
          {decide.length ? <ul className="home-list">{decide.map(item => (
            <li className="home-row" key={item.id}>
              <button type="button" className="home-row-link" onClick={() => onOpenDecide(item.squad)}>{item.ask}</button>
              {projectButton(item.squad, item.squadName ?? item.squad)}
            </li>
          ))}</ul> : <p className="home-message">No open decisions</p>}
        </section>
        <section className="home-column" aria-labelledby="home-try">
          <h2 id="home-try">Try</h2>
          {active.length ? <ul className="home-list" aria-label="Unopened results">{active.map(row => (
            <li className="home-row" key={row.id}>
              <div className="home-row-main">
                <a className="home-row-link" href={row.href} target="_blank" rel="noopener noreferrer"
                  ref={link => {
                    if (link && restoredFocus.current === row.id) {
                      link.focus();
                      restoredFocus.current = null;
                    }
                  }}
                  onClick={() => record(row, "openedAt")}
                  onAuxClick={event => { if (event.button === 1) record(row, "openedAt"); }}>{row.label}</a>
                {row.noteCount > 0 && <span className="home-badge">{row.noteCount} {row.noteCount === 1 ? "note" : "notes"}</span>}
              </div>
              {projectButton(row.projectId, row.projectName)}
            </li>
          ))}</ul> : !error && <p className="home-message" role="status">{digest ? "No unopened results" : "Loading playable results…"}</p>}
          {!!discovery.length && <details className="home-discovery">
            <summary>Discovery <span className="home-badge">{discovery.length}</span></summary>
            <ul className="home-list">{discovery.map(row => (
              <li className="home-row" key={row.id}>
                <div className="home-row-main">
                  <span>{row.label}</span>
                  <button type="button" className="home-action" aria-label={`Restore ${row.label}`} onClick={() => {
                    restoredFocus.current = row.id;
                    record(row, "restoredAt");
                  }}>Restore</button>
                </div>
                {projectButton(row.projectId, row.projectName)}
              </li>
            ))}</ul>
          </details>}
        </section>
        <section className="home-column" aria-labelledby="home-watch">
          <h2 id="home-watch">Watch</h2>
          {watch.length ? <ul className="home-list">{watch.map(project => (
            <li className="home-row" key={project.projectId}>
              <button type="button" className="home-watch-row" onClick={() => onOpenProject(project.projectId)}>
                <span>{project.name}</span>
                <span className="home-status">
                  {project.running && <span className="home-badge" data-status="running">Running</span>}
                  {project.held && <span className="home-badge" data-status="held">Held</span>}
                </span>
              </button>
            </li>
          ))}</ul> : !error && <p className="home-message">{digest ? "No running or held projects" : "Loading project status…"}</p>}
        </section>
      </div>
    </div>
  );
}
