import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import type { DecisionItem } from "./BoringDecisionDesk";
import { NEEDS_YOU_VISIBLE, openNeedsYouRow, type NeedsYouRow } from "./BoringInbox";
import { openDecideAt } from "./decideLink";
import { computeDecideCounts, formatDecideCount } from "./decideCounts";
import { useProposalCounts } from "./proposalCounts";
import {
  buildHomePortfolio, readTryHistory, recordTryVisit,
  rememberUndatedResults, saveTryHistory, type HomeTryRow,
} from "./homePortfolio";
import { fetchReturnDigest, type ReturnDigest } from "./returnDigest";
import { refreshTeams, saveTeams, SLEEP_FOLDER_NAME, UNASSIGNED, type FolderDef, type TeamDef, type TeamView } from "./teams";
import { getLastFolder, migrateLastFolder, partitionViews, patchTeamsFolder, setLastFolder } from "./boringFolders";
import { openContextMenu, teamCtxItems } from "./CommandPalette";
import { captureFocusReturn, restoreFocusReturn } from "./ctxMenuLogic";
import { Modal } from "./TeamActions";
import { createPortal } from "react-dom";
import type { boringSidebarModel } from "./BoringAde";
import { mainView } from "./projectOrder";
import { knownFolderNames, projectOrder } from "./projectOrderActions";
import { MainMarker } from "./MainMarker";
import { isThrowawayLane } from "../server/lane-pure.mjs";
import { UtilityIcon } from "./utilityIcons";
import "./boringHome.css";

type Props = {
  owner: string;
  inWorkspace?: boolean;
  decisions: DecisionItem[];
  decideCount?: number | null;
  decideCountsByProject?: ReadonlyMap<string, number>;
  attention: NeedsYouRow[];
  onOpenAttentionRow: (row: NeedsYouRow) => void;
  views: TeamView[];
  folders: FolderDef[];
  projectModel: typeof boringSidebarModel;
  renderDirection: (team: TeamDef) => ReactNode;
  onNewProject?: () => void;
  now: number;
  onOpenDecide: (projectId: string) => void;
  onOpenProject: (projectId: string) => void;
  onOpenLane: (view: TeamView, laneId: string, model: ReturnType<typeof boringSidebarModel>) => void;
  onOpenAttention: () => void;
  onOpenMain: (view: TeamView) => void;
};

export const HOME_TRY_VISIBLE = 5;
export const HOME_PROJECTS_VISIBLE = 6;
const HOME_DIGEST_TIMEOUT_MS = 15_000;

export function BoringHome({ owner, inWorkspace, decisions, decideCount, decideCountsByProject, attention, onOpenAttentionRow, views, folders, projectModel, renderDirection, now, onNewProject, onOpenDecide, onOpenProject, onOpenLane, onOpenAttention, onOpenMain }: Props) {
  const [digest, setDigest] = useState<ReturnDigest | null>(null);
  const [history, setHistory] = useState(() => readTryHistory(owner));
  const [error, setError] = useState(false);
  const [request, setRequest] = useState(0);
  const restoredFocus = useRef<string | null>(null);
  const [showAllTry, setShowAllTry] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    const deadline = setTimeout(() => {
      controller.abort();
      setError(true);
    }, HOME_DIGEST_TIMEOUT_MS);
    fetchReturnDigest({ portfolio: true, signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(result?.projects)) throw new Error("Invalid Home portfolio digest");
      setHistory(current => rememberUndatedResults(result, current, Date.now()));
      setDigest(result);
    }).catch(() => {
      if (!controller.signal.aborted) setError(true);
    }).finally(() => clearTimeout(deadline));
    return () => {
      clearTimeout(deadline);
      controller.abort();
    };
  }, [request]);
  useEffect(() => saveTryHistory(owner, history), [owner, history]);

  const running = new Set(views.filter(view => view.running > 0).map(view => view.team.id));
  const { decide, active, discovery, watch } = buildHomePortfolio(digest, decisions, history, now, running);
  const decideRows = [
    ...attention.filter(row => Boolean(row.chatDecisionId)).map(row => ({ row, since: row.since, priority: row.item.kind === "error" || row.item.kind === "permission" ? 0 : 1 })),
    ...decide.map(item => ({ item, since: item.ts, priority: 1 })),
  ].sort((a, b) => a.priority - b.priority || a.since - b.since);
  const moreDecide = decideRows.length - NEEDS_YOU_VISIBLE;
  const proposalCounts = useProposalCounts();
  const fallbackCounts = computeDecideCounts({ decisions, views, folders, chatOffersByProject: new Map(), proposalCounts, decisionsKnown: true });
  const badgeCount = decideCount !== undefined ? decideCount : fallbackCounts.total;
  const countsByProject = decideCountsByProject ?? fallbackCounts.byProject;
  const moreTry = active.length - HOME_TRY_VISIBLE;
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
      <div className="home-columns" data-workspace={inWorkspace || undefined}>
        {!inWorkspace && <section className="home-column" aria-labelledby="home-decide">
          <div className="home-row-main"><h2 id="home-decide">Decide</h2><span className="home-badge" title="Open items">{formatDecideCount(badgeCount)}</span></div>
          {decideRows.length > 0 ? <ul className="home-list">
            {decideRows.slice(0, NEEDS_YOU_VISIBLE).map(entry => "row" in entry ? (
              <li className="home-row" key={`attention-${entry.row.item.id}`}>
                <button type="button" className="home-row-link" onClick={() => entry.row.chatDecisionId ? openDecideAt(entry.row.chatDecisionId) : openNeedsYouRow(entry.row, onOpenAttentionRow)}>{entry.row.who}</button>
                {projectButton(entry.row.teamId, entry.row.project)}
              </li>
            ) : (
              <li className="home-row" key={entry.item.id}>
                <button type="button" className="home-row-link" onClick={() => openDecideAt(entry.item.id)}>{entry.item.ask}</button>
                {projectButton(entry.item.squad, entry.item.squadName ?? entry.item.squad)}
              </li>
            ))}
          </ul> : <p className="home-message">Nothing needs you</p>}
          {moreDecide > 0 && <button type="button" className="home-action" onClick={onOpenAttention}>▸ {moreDecide} more in Decide</button>}
        </section>}
        <section className="home-column" aria-labelledby="home-try">
          <h2 id="home-try">Try</h2>
          {active.length ? <ul className="home-list" aria-label="Unopened results">{(showAllTry ? active : active.slice(0, HOME_TRY_VISIBLE)).map(row => (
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
          {moreTry > 0 && <button type="button" className="home-action" aria-expanded={showAllTry}
            onClick={() => setShowAllTry(value => !value)}>{showAllTry ? "▾ Show fewer" : `▸ +${moreTry} more results`}</button>}
          {!!discovery.length && <details className="home-discovery">
            <summary>Discovery <span className="home-badge">{discovery.length}</span></summary>
            <ul className="home-list">{discovery.map(row => (
              <li className="home-row" key={row.id}>
                <div className="home-row-main">
                  <span>{row.label}</span>
                  <button type="button" className="home-action" aria-label={`Restore ${row.label}`} onClick={() => {
                    restoredFocus.current = row.id;
                    // A restored row may land past the cap; expand so its link mounts and takes focus.
                    if (active.length >= HOME_TRY_VISIBLE) setShowAllTry(true);
                    record(row, "restoredAt");
                  }}>Restore</button>
                </div>
                {projectButton(row.projectId, row.projectName)}
              </li>
            ))}</ul>
          </details>}
        </section>
      </div>
      <HomeProjects {...{ views, folders, projectModel, renderDirection, now, onNewProject, onOpenProject, onOpenLane, onOpenAttention, onOpenMain }}
        decideCountsByProject={countsByProject} watch={watch} />
    </div>
  );
}

type ProjectsProps = Omit<Props, "owner" | "onOpenDecide" | "decisions" | "attention" | "onOpenAttentionRow" | "decideCount"> & {
  decideCountsByProject: ReadonlyMap<string, number>;
  watch: ReturnType<typeof buildHomePortfolio>["watch"];
};

function HomeProjects({ views, folders, projectModel, renderDirection, now, onNewProject, onOpenProject, onOpenLane, onOpenAttention, onOpenMain, decideCountsByProject, watch }: ProjectsProps) {
  // Only the Home cards use this roster. Project actions still receive the full view.
  const cardViews = new Map(views.map((view): [TeamView, TeamView] => {
    const lanes = view.lanes.filter(({ lane }) => !lane.id.toLowerCase().startsWith("bk-") && !isThrowawayLane(lane.id));
    if (lanes.length === view.lanes.length) return [view, view];
    const hiddenMembers = new Set(view.lanes.filter(lane => !lanes.includes(lane))
      .flatMap(lane => lane.members.map(member => member.agent.id)));
    const members = view.members.filter(member => !hiddenMembers.has(member.agent.id));
    return [view, { ...view, lanes, members, running: members.filter(member => member.agent.status === "running").length }];
  }));
  const projects = views.filter(view => view.team.id !== UNASSIGNED.id || projectModel(cardViews.get(view), now).totalNeedsYou > 0);
  const main = mainView(projects);
  const { activeViews: allActive, folderGroups } = partitionViews(projects.filter(view => view !== main), folders,
    view => {
      const model = projectModel(cardViews.get(view), now, folders.some(folder => folder.asleep && folder.name === view.team.folder));
      return { needsYou: decideCountsByProject.get(view.team.id.toLowerCase()) ?? 0, err: model.projectErr };
    });
  const [showAllProjects, setShowAllProjects] = useState(false);
  const mainCount = main ? 1 : 0;
  const hiddenProjects = Math.max(0, mainCount + allActive.length - HOME_PROJECTS_VISIBLE);
  const activeViews = showAllProjects ? allActive : allActive.slice(0, Math.max(0, HOME_PROJECTS_VISIBLE - mainCount));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState<{ team: TeamDef; returnTo: unknown } | null>(null);

  const knownFolders = knownFolderNames(folders);
  type Drag = { id: string; group: string; grip: HTMLElement; pointer: number; over?: string; where: "before" | "after" };
  const dragRef = useRef<Drag | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const updateDrag = (next: Drag | null) => {
    dragRef.current = next;
    setDrag(next);
  };
  const finishDrag = (commit: boolean) => {
    const current = dragRef.current;
    if (!current) return;
    updateDrag(null);
    if (current.grip.hasPointerCapture(current.pointer)) current.grip.releasePointerCapture(current.pointer);
    if (commit && current.over) void projectOrder.drop(current.id, current.over, current.where, knownFolders);
  };
  useEffect(() => {
    if (!drag) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && dragRef.current) {
        event.preventDefault();
        finishDrag(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [drag, knownFolders]);
  const moveDrag = (event: PointerEvent<HTMLElement>) => {
    const current = dragRef.current;
    if (!current || current.pointer !== event.pointerId) return;
    const hit = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-order-id]");
    if (!hit || hit.dataset.orderId === current.id || hit.dataset.orderGroup !== current.group) {
      if (current.over) updateDrag({ ...current, over: undefined });
      return;
    }
    const rect = hit.getBoundingClientRect();
    const where = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    if (hit.dataset.orderId !== current.over || where !== current.where) updateDrag({ ...current, over: hit.dataset.orderId, where });
  };

  const [openFolders, setOpenFolders] = useState<Record<string, boolean>>(() => {
    try {
      const value = JSON.parse(localStorage.getItem("vs.boringOpenFolders") ?? "{}");
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  });
  const rememberOpenFolders = (next: Record<string, boolean>) => {
    try { localStorage.setItem("vs.boringOpenFolders", JSON.stringify(next)); } catch {}
    return next;
  };
  const migrateOpenFolder = (from: string, to?: string) => setOpenFolders(current => {
    if (!Object.hasOwn(current, from)) return current;
    const next = { ...current };
    if (to) next[to] = next[from];
    delete next[from];
    return rememberOpenFolders(next);
  });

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
  const createFolder = () => {
    const name = window.prompt("New folder name")?.trim();
    if (name) void update(() => changeFolder({ op: "createFolder", name }));
  };
  const renameFolder = (folder: FolderDef) => {
    const name = window.prompt("Rename folder", folder.name)?.trim();
    if (name && name !== folder.name) void update(async () => {
      await changeFolder({ op: "renameFolder", name: folder.name, newName: name });
      migrateLastFolder(folder.name, name);
      migrateOpenFolder(folder.name, name);
    });
  };
  const deleteFolder = (folder: FolderDef) => {
    if (window.confirm(`Delete folder "${folder.name}"? Its projects move back to Active.`)) void update(async () => {
      await changeFolder({ op: "deleteFolder", name: folder.name });
      migrateLastFolder(folder.name);
      migrateOpenFolder(folder.name);
    });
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
      target = SLEEP_FOLDER_NAME;
      for (let n = 2; folders.some(f => f.name === target); n++) target = `${SLEEP_FOLDER_NAME} ${n}`;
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

  const [expandedLanes, setExpandedLanes] = useState<Record<string, boolean>>({});
  const card = (view: TeamView, folder?: FolderDef) => {
    const { team } = view;
    const cardView = cardViews.get(view) ?? view;
    const model = projectModel(cardView, now, folder?.asleep);
    const { conversations, projectErr, core, hubNeedsYou, deskErr } = model;
    const projectDecideCount = decideCountsByProject.get(team.id.toLowerCase()) ?? 0;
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
    const lanePriority = (lane: (typeof visibleLanes)[number]) => lane.err || lane.needsYou ? 0 : lane.running ? 1 : 2;
    const sortedLanes = [...visibleLanes].sort((a, b) => lanePriority(a) - lanePriority(b));
    const laneLimit = sortedLanes.length === 6 ? 6 : 5;
    const moreLanes = sortedLanes.length - laneLimit;
    const expanded = Boolean(expandedLanes[team.id]);
    const sleepAction = folder?.asleep ? "Wake" : "Sleep";
    const isMain = view === main;
    const reorderable = !isMain && team.id !== UNASSIGNED.id;
    const group = folder?.name ?? "";
    return (
      <article className="home-column home-project-card" key={team.id} data-testid={`home-project-${team.id}`}
        data-main={isMain || undefined} data-order-id={reorderable ? team.id : undefined} data-order-group={group}
        data-drop={drag?.over === team.id ? drag?.where : undefined}>
        <div className="home-row-main">
          {reorderable && <span className="home-drag-grip" aria-hidden="true" title="Drag to reorder (or use Move up and Move down in Actions)"
            onPointerDown={event => {
              if (event.button !== 0 || dragRef.current) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              updateDrag({ id: team.id, group, grip: event.currentTarget, pointer: event.pointerId, where: "before" });
            }} onPointerMove={moveDrag}
            onPointerUp={event => { if (dragRef.current?.pointer === event.pointerId) finishDrag(true); }}
            onPointerCancel={event => { if (dragRef.current?.pointer === event.pointerId) finishDrag(false); }}
            onLostPointerCapture={event => { if (dragRef.current?.pointer === event.pointerId) finishDrag(false); }}>⠿</span>}
          <button type="button" className="home-row-link" onClick={() => onOpenProject(team.id)}>{team.name}</button>
          {isMain && <><MainMarker /><button type="button" className="home-action"
            aria-label={`Open ${team.name} Buddy chat`} onClick={() => onOpenMain(view)}>Open</button></>}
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
          {(cardView.running > 0 || status?.running) && <span className="home-badge" data-status="running">Running</span>}
          {status?.held && !heldByDirection && <span className="home-badge" data-status="held">Held</span>}
          {projectDecideCount > 0 && <button type="button" className="home-badge home-attention"
            data-status={projectErr ? "error" : "needs you"} aria-label={`${projectDecideCount} need you in ${team.name}`}
            onClick={onOpenAttention}>{projectDecideCount} need you</button>}
        </div>
        <ul className="home-list" aria-label={`${team.name} lanes`}>
          {(expanded ? sortedLanes : sortedLanes.slice(0, laneLimit)).map(lane => {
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
        {moreLanes > 0 && <button type="button" className="home-action" aria-expanded={expanded}
          onClick={() => setExpandedLanes(current => ({ ...current, [team.id]: !expanded }))}>
          {expanded ? "▾ Show fewer" : `▸ ${moreLanes} more`}
        </button>}
        <button type="button" className="home-action home-sleep-action" disabled={pending}
          aria-label={`${sleepAction} ${team.name}`} onClick={() => void toggleProjectSleep(team, folder)}>{sleepAction}</button>
      </article>
    );
  };

  return (
    <section aria-labelledby="home-projects" className="home-projects">
      <div className="home-header">
        <h2 id="home-projects">Projects</h2>
        <button type="button" className="home-action" disabled={pending} onClick={createFolder}>+ New folder</button>
        {onNewProject && <button type="button" id="home-new-project" className="home-action" aria-label="New project" onClick={onNewProject}><UtilityIcon kind="new-project" /><span>New project</span></button>}
      </div>
      {error && !removing && <p className="home-message" role="alert">{error}</p>}
      {(main || allActive.length > 0) && <div className="home-columns">
        {main && card(main, folders.find(folder => folder.name === main.team.folder))}
        {activeViews.map(view => card(view))}
      </div>}
      {hiddenProjects > 0 && <button type="button" className="home-action" aria-expanded={showAllProjects}
        onClick={() => setShowAllProjects(value => !value)}>{showAllProjects ? "▾ Show fewer" : `▸ +${hiddenProjects} more projects`}</button>}
      {folderGroups.map(({ folder, views: projects, needsYou, err }) => (
        <section key={folder.name} aria-label={folder.name} className="home-folder">
          {folder.name !== SLEEP_FOLDER_NAME && <div className="home-folder-controls">
            <button type="button" className="home-action" disabled={pending} aria-label={`${folder.name} folder actions`} aria-haspopup="menu"
              onClick={event => openContextMenu(event, [
                { label: "Rename folder…", run: () => renameFolder(folder) },
                { label: "Delete folder", danger: true, run: () => deleteFolder(folder) },
              ])}>⋯</button>
            <button type="button" className="home-action home-folder-action" disabled={pending}
              aria-label={`${folder.asleep ? "Wake" : "Sleep"} folder ${folder.name}`} onClick={() => void update(() =>
                changeFolder({ op: "setFolderAsleep", name: folder.name, asleep: !folder.asleep }))}>{folder.asleep ? "Wake folder" : "Sleep folder"}</button>
          </div>}
          <details open={openFolders[folder.name] ?? !folder.asleep} onToggle={event => {
            const expanded = event.currentTarget.open;
            setOpenFolders(current => {
              if ((current[folder.name] ?? !folder.asleep) === expanded) return current;
              return rememberOpenFolders({ ...current, [folder.name]: expanded });
            });
          }}>
            <summary>{folder.name} <span className="home-badge">{projects.length}</span>
              {folder.asleep && <span className="home-badge">Asleep</span>}
              {needsYou > 0 && <span className="home-badge" data-status={err ? "error" : "needs you"}>{needsYou} need you</span>}
            </summary>
            {projects.length > 0 ? <div className="home-columns">{projects.map(view => card(view, folder))}</div>
              : <p className="home-message">No projects</p>}
          </details>
        </section>
      ))}
      {!main && allActive.length === 0 && folderGroups.length === 0 && <p className="home-message">No projects</p>}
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
