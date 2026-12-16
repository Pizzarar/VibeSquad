import { useEffect, useRef, useState, type ReactNode } from "react";
import { useOpenDecisions } from "./BoringDecisionDesk";
import {
  buildHomePortfolio, readTryHistory, recordTryVisit,
  rememberUndatedResults, saveTryHistory, type HomeTryRow,
} from "./homePortfolio";
import { fetchReturnDigest, type ReturnDigest } from "./returnDigest";
import { refreshTeams, saveTeams, UNASSIGNED, type FolderDef, type TeamDef, type TeamView } from "./teams";
import { getLastFolder, partitionViews, patchTeamsFolder, setLastFolder } from "./boringFolders";
import { openContextMenu, teamCtxItems } from "./CommandPalette";
import { captureFocusReturn, restoreFocusReturn } from "./ctxMenuLogic";
import { Modal } from "./TeamActions";
import { createPortal } from "react-dom";
import type { boringSidebarModel } from "./BoringAde";
import "./boringHome.css";

type Props = {
  owner: string;
  views: TeamView[];
  folders: FolderDef[];
  projectModel: typeof boringSidebarModel;
  renderDirection: (team: TeamDef) => ReactNode;
  onNewProject: () => void;
  now: number;
  onOpenDecide: (projectId: string) => void;
  onOpenProject: (projectId: string) => void;
  onOpenLane: (view: TeamView, laneId: string, model: ReturnType<typeof boringSidebarModel>) => void;
  onOpenAttention: (view: TeamView) => void;
};

export function BoringHome({ owner, views, folders, projectModel, renderDirection, now, onNewProject, onOpenDecide, onOpenProject, onOpenLane, onOpenAttention }: Props) {
  const decisions = useOpenDecisions();
  const [digest, setDigest] = useState<ReturnDigest | null>(null);
  const [history, setHistory] = useState(() => readTryHistory(owner));
  const [error, setError] = useState(false);
  const [request, setRequest] = useState(0);
  const restoredFocus = useRef<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    fetchReturnDigest({ portfolio: true, signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(result?.projects)) throw new Error("Invalid Home portfolio digest");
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
      <header className="home-header"><h1>Home</h1></header>
      {error && <p className="home-message home-load-error" role="alert">Could not load playable results or project status.{" "}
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
      <HomeProjects {...{ views, folders, projectModel, renderDirection, now, onNewProject, onOpenProject, onOpenLane, onOpenAttention }}
        watch={watch} />
    </div>
  );
}

type ProjectsProps = Omit<Props, "owner" | "onOpenDecide"> & {
  watch: ReturnType<typeof buildHomePortfolio>["watch"];
};

function HomeProjects({ views, folders, projectModel, renderDirection, now, onNewProject, onOpenProject, onOpenLane, onOpenAttention, watch }: ProjectsProps) {
  const { activeViews, folderGroups } = partitionViews(views.filter(view => view.team.id !== UNASSIGNED.id), folders);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState<{ team: TeamDef; returnTo: unknown } | null>(null);

  const update = async (action: () => Promise<void>) => {
    setPending(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };
  const changeFolder = async (op: Parameters<typeof patchTeamsFolder>[0]) => {
    const result = await patchTeamsFolder(op);
    if (!result.ok) throw new Error(result.error || "Could not update project folders.");
  };
  const toggleProjectSleep = (team: TeamDef, folder?: FolderDef) => update(async () => {
    if (folder?.asleep) {
      await changeFolder({ op: "setTeamFolder", teamId: team.id, folder: null });
      setLastFolder(team.id, folder.name);
      return;
    }
    const asleep = folders.filter(f => f.asleep);
    let target = asleep.find(f => f.name === getLastFolder(team.id))?.name ?? asleep[0]?.name;
    if (!target) {
      target = "Backlog";
      for (let n = 2; folders.some(f => f.name === target); n++) target = `Backlog ${n}`;
      await changeFolder({ op: "createFolder", name: target, asleep: true });
    }
    await changeFolder({ op: "setTeamFolder", teamId: team.id, folder: target });
    setLastFolder(team.id, null);
  });
  const dismiss = () => {
    restoreFocusReturn(removing?.returnTo);
    setRemoving(null);
    setError("");
  };
  const confirmRemove = (team: TeamDef) => update(async () => {
    const result = await saveTeams(current => current.filter(item => item.id !== team.id));
    if (!result.disk) {
      await refreshTeams();
      throw new Error("Could not remove the project from the registry.");
    }
    setLastFolder(team.id, null);
    setRemoving(null);
    document.getElementById("home-new-project")?.focus();
  });

  const card = (view: TeamView, folder?: FolderDef) => {
    const { team } = view;
    const model = projectModel(view, now);
    const { conversations, totalNeedsYou, projectErr, core, hubNeedsYou, deskErr } = model;
    const status = watch.find(project => project.projectId === team.id);
    const heldByDirection = Boolean(team.direction?.hold);
    const lanes = core.bugs.pin ? [...conversations, {
      laneId: "_bugs", name: core.bugs.label, err: core.bugs.err,
      needsYou: core.bugs.needsYou, running: core.bugs.pin.running,
      brainstormStatus: core.bugs.pin.brainstorm?.agent.status ?? "none",
      leadStatus: core.bugs.pin.lead?.agent.status ?? "none",
    }] : conversations;
    const deskRunning = [core.overlord.status, core.riffbot.status].filter(state => state === "running").length
      + core.deskWorkers.filter(worker => worker.agent.status === "running").length;
    const visibleLanes = hubNeedsYou || deskErr || deskRunning || !lanes.length ? [{
      laneId: "_desk", name: "Desk", err: deskErr, needsYou: hubNeedsYou, running: deskRunning,
      brainstormStatus: core.riffbot.status, leadStatus: core.overlord.status,
    }, ...lanes] : lanes;
    const sleepAction = folder?.asleep ? "Wake" : "Sleep";
    return (
      <article className="home-column home-project-card" key={team.id} data-testid={`home-project-${team.id}`}>
        <div className="home-row-main">
          <button type="button" className="home-row-link" onClick={() => onOpenProject(team.id)}>{team.name}</button>
          <button type="button" className="home-action" aria-label={`${team.name} actions`} aria-haspopup="menu"
            disabled={pending} onClick={event => {
              const trigger = event.currentTarget;
              openContextMenu(event, [...teamCtxItems(view, { folders }), {
                label: "Remove project…", danger: true, separatorBefore: true,
                run: () => { setError(""); setRemoving({ team, returnTo: captureFocusReturn(trigger) }); },
              }]);
            }}>⋯</button>
        </div>
        <div className="home-project-status">
          {renderDirection(team)}
          {(view.running > 0 || status?.running) && <span className="home-badge" data-status="running">Running</span>}
          {status?.held && !heldByDirection && <span className="home-badge" data-status="held">Held</span>}
          {totalNeedsYou > 0 && <button type="button" className="home-badge home-attention"
            data-status={projectErr ? "error" : "needs you"} aria-label={`${totalNeedsYou} need you in ${team.name}`}
            onClick={() => onOpenAttention(view)}>{totalNeedsYou} need you</button>}
        </div>
        <ul className="home-list" aria-label={`${team.name} lanes`}>
          {visibleLanes.map(lane => {
            const status = lane.err ? "Error" : lane.needsYou ? "Needs you" : lane.running ? "Running"
              : lane.brainstormStatus === "none" && lane.leadStatus === "none" ? "Ready to start" : "Idle";
            return <li className="home-row" key={lane.laneId}>
              <button type="button" className="home-row-main home-lane-link" onClick={() => onOpenLane(view, lane.laneId, model)}>
                <span>{lane.name}</span>
                <span className="home-badge" data-status={status.toLowerCase()}>{status}</span>
              </button>
            </li>;
          })}
        </ul>
        <button type="button" className="home-action home-sleep-action" disabled={pending}
          aria-label={`${sleepAction} ${team.name}`} onClick={() => void toggleProjectSleep(team, folder)}>{sleepAction}</button>
      </article>
    );
  };

  return (
    <section aria-labelledby="home-projects" className="home-projects">
      <div className="home-header">
        <h2 id="home-projects">Projects</h2>
        <button type="button" id="home-new-project" className="home-action" onClick={onNewProject}>+ New project</button>
      </div>
      {error && !removing && <p className="home-message" role="alert">{error}</p>}
      {activeViews.length > 0 && <div className="home-columns">{activeViews.map(view => card(view))}</div>}
      {folderGroups.map(({ folder, views: projects }) => (
        <section key={folder.name} aria-label={folder.name} className="home-folder">
          <details open={!folder.asleep}>
            <summary>{folder.name} <span className="home-badge">{projects.length}</span>
              {folder.asleep && <span className="home-badge">Asleep</span>}
            </summary>
            <button type="button" className="home-action home-folder-action" disabled={pending}
              aria-label={`${folder.asleep ? "Wake" : "Sleep"} folder ${folder.name}`} onClick={() => void update(() =>
                changeFolder({ op: "setFolderAsleep", name: folder.name, asleep: !folder.asleep }))}>{folder.asleep ? "Wake folder" : "Sleep folder"}</button>
            {projects.length > 0 ? <div className="home-columns">{projects.map(view => card(view, folder))}</div>
              : <p className="home-message">No projects</p>}
          </details>
        </section>
      ))}
      {activeViews.length === 0 && folderGroups.length === 0 && <p className="home-message">No projects</p>}
      {removing && createPortal(
        <Modal title={`Remove ${removing.team.name}?`} onClose={pending ? () => {} : dismiss} footer={<>
          <button type="button" className="btn ghost small" disabled={pending} onClick={dismiss}>Cancel</button>
          <button type="button" className="btn bad small" disabled={pending}
            onClick={() => void confirmRemove(removing.team)}>{pending ? "Removing…" : "Remove project"}</button>
        </>}>
          <p>Removes the project from the shared registry. Agents and files are kept.</p>
          {error && <p role="alert">{error}</p>}
        </Modal>, document.body)}
    </section>
  );
}
