import { useEffect, useState, type KeyboardEvent } from "react";
import { fetchReturnDigest, type ReturnProject } from "./returnDigest";
import type { TeamView } from "./teams";
import { UnknownNote, useRunnerLink } from "./WorkingSignal";
import "./shellV2Cockpit.css";

const PHONE_TABS = ["Chat", "Try", "Needs", "Projects"] as const;
export type ShellV2PhoneTab = typeof PHONE_TABS[number];
// Owner 12-22 rule: asks have one entry point, "Needs you". No Decide or Direction tab on the phone.
const TAB_LABEL: Record<ShellV2PhoneTab | "Direction", string> = { Chat: "Chat", Try: "Try", Needs: "Needs you", Projects: "Projects", Direction: "Needs you" };

export function ShellV2PhoneTabs({ active, onPick, needsCount }: {
  active: ShellV2PhoneTab;
  onPick: (tab: ShellV2PhoneTab) => void;
  needsCount: number | null;
}) {
  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    const index = Math.max(0, PHONE_TABS.indexOf(active));
    const last = PHONE_TABS.length - 1;
    const next = { ArrowLeft: index === 0 ? last : index - 1, ArrowRight: index === last ? 0 : index + 1, Home: 0, End: last };
    const target = next[event.key as keyof typeof next];
    if (target === undefined) return;
    event.preventDefault();
    onPick(PHONE_TABS[target]);
    event.currentTarget.querySelectorAll("button")[target]?.focus();
  }

  return <nav className="shell-v2-phone-tabs" role="tablist" aria-label="Cockpit" onKeyDown={onKeyDown}>
    {PHONE_TABS.map(tab => <button key={tab} type="button" role="tab" id={`shell-v2-phone-tab-${tab.toLowerCase()}`}
      aria-controls="shell-v2-phone-panel" aria-selected={tab === active} tabIndex={tab === active ? 0 : -1}
      onClick={() => onPick(tab)}>
      {TAB_LABEL[tab]}{tab === "Needs" && (needsCount === null || needsCount > 0) && <span className="shell-v2-decide-count">{needsCount === null ? "—" : needsCount}</span>}
    </button>)}
  </nav>;
}

export function ShellV2PhoneProjects({ views, current, counts, onOpen }: {
  views: TeamView[]; counts: ReadonlyMap<string, number>; current: string | undefined; onOpen: (id: string) => void;
}) {
  const link = useRunnerLink();
  return <section className="shell-v2-phone-cards" aria-label="Projects">
    {views.length === 0 && <p>No projects yet.</p>}
    {views.map(({ team, running, needsYou }) => <article className="shell-v2-phone-card" key={team.id}>
      <div><h2>{team.name || team.id}</h2><p>{link === "up" ? `${running} running` : <UnknownNote text={`status unknown${running > 0 ? ` · last known ${running} running` : ""}`} />} · {counts.get(team.id.toLowerCase()) ?? needsYou} need you</p></div>
      {current === team.id ? <span>Open now</span> :
        <button type="button" className="btn" aria-label={`Open ${team.name || team.id}`} onClick={() => onOpen(team.id)}>Open</button>}
    </article>)}
  </section>;
}

export function ShellV2PhoneTry({ project }: { project: string | undefined }) {
  const [result, setResult] = useState<{ project: string; value: ReturnProject | null; error?: boolean }>();
  const [attempt, setAttempt] = useState(0);
  const shown = result?.project === project ? result : undefined;

  useEffect(() => {
    if (!project) return;
    const controller = new AbortController();
    fetchReturnDigest({ project, portfolio: true, signal: controller.signal }).then(digest => {
      const value = digest.projects.find(item => item.projectId.toLowerCase() === project.toLowerCase()) ?? null;
      if (!controller.signal.aborted) setResult({ project, value });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ project, value: null, error: true });
    });
    return () => controller.abort();
  }, [project, attempt]);

  if (!project) return <p className="shell-v2-phone-cards">Select a project to see its playable results.</p>;
  const playable = shown?.value?.playable.filter(item => item.href) ?? [];
  return <section className="shell-v2-phone-cards" aria-label="Playable results">
    <div className="shell-v2-phone-card">
      <h2>Playable results</h2>
      <button type="button" className="btn" disabled={!shown} onClick={() => { setResult(undefined); setAttempt(value => value + 1); }}>
        {shown?.error ? "Retry" : "Refresh"}
      </button>
    </div>
    {!shown ? <p role="status">Loading playable results…</p> : shown.error ? <p role="alert">Playable results are unavailable. Tap Retry to try again.</p> :
      playable.length === 0 ? <p>No playable results yet.</p> : <ul>
        {playable.map(item => <li key={item.kind === "version" ? item.versionId : item.href}>
          <a href={item.href!} target="_blank" rel="noopener noreferrer">{item.label}</a>
        </li>)}
      </ul>}
  </section>;
}
