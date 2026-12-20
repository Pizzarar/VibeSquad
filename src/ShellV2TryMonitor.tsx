import { useEffect, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import { DiagnosticsModal } from "./DiagnosticsModal";
import { fetchReturnDigest, type ReturnProject } from "./returnDigest";
import { getTeams, isHubLane, useTeams } from "./teams";
import { useStaleBuild } from "./userName";
import { vsGitCommits, vsGitStatus, type VsCommitMeta } from "./vsGit";
import { selectTryBuild, sendTryHit, tagTryPoint, TryHitError, TRY_HIT_TEXT_LIMIT, type TryBuild, type TryTag } from "./shellV2TryMonitorLogic";
import "./shellV2TryMonitor.css";

const PRESETS = ["Looks wrong", "Doesn't click", "Too slow"];

export function ShellV2TryMonitor({ projectId }: { projectId: string | null }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [diagnostics, setDiagnostics] = useState(false);
  function close() { dialog.current?.close(); }
  return (
    <>
      <button type="button" aria-haspopup="dialog" onClick={() => {
        setOpen(true);
        dialog.current?.showModal();
      }}>Try</button>
      <dialog ref={dialog} className="shell-v2-try-dialog" aria-label="Try monitor" onClose={() => setOpen(false)}>
        {open && <ShellV2TryPanel {...{ projectId, close }} onOpenDiagnostics={() => {
          close();
          setDiagnostics(true);
        }} />}
      </dialog>
      {diagnostics && <DiagnosticsModal onClose={() => setDiagnostics(false)} />}
    </>
  );
}

export function ShellV2TryPanel({ projectId, close, children, reportHits = true, onOpenDiagnostics }: { projectId: string | null; close?: () => void; children?: ReactNode; reportHits?: boolean; onOpenDiagnostics?: () => void }) {
  const [build, setBuild] = useState<TryBuild | null>(null);
  const [changes, setChanges] = useState<ReturnProject["changes"]>([]);
  const [diagnostics, setDiagnostics] = useState(false);
  const [loading, setLoading] = useState(Boolean(projectId));
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    fetchReturnDigest({ project: projectId, portfolio: true, signal: controller.signal })
      .then(digest => {
        if (controller.signal.aborted) return;
        setBuild(selectTryBuild(digest, projectId));
        setChanges(digest.projects.find(project => project.projectId.toLowerCase() === projectId.toLowerCase())?.changes ?? []);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [projectId, revision]);

  function refresh() {
    setLoading(true);
    setError(false);
    setRevision(value => value + 1);
  }

  return (
    <section className="shell-v2-try" aria-label="Try monitor" data-testid="shell-v2-try-monitor">
      {projectId && build ? (
        <TryPreview key={JSON.stringify([build.versionId, build.href])} {...{ projectId, build, refresh, revision, loading, error, close, reportHits }} />
      ) : (
        <header className="shell-v2-try-header">
          <h2>Try</h2>
          <span className="shell-v2-try-meta" role="status">
            {!projectId ? "Open a project to try its build." : loading ? "Checking for a playable build…"
              : error ? "Could not check for a playable build." : "No registered web preview for this project."}
          </span>
          {projectId && !loading && <button type="button" onClick={refresh}>{error ? "Retry" : "Refresh"}</button>}
          {close && <button type="button" onClick={close}>Close Try</button>}
        </header>
      )}
      {projectId && !build && (loading ? (
        <div className="shell-v2-try-fallback shell-v2-try-skeleton" aria-hidden="true">
          <div><span /><span /></div>
          <div><span /><span /></div>
        </div>
      ) : <TryFallback projectId={projectId} changes={changes} digestUnavailable={error}
        onOpenDiagnostics={onOpenDiagnostics ?? (() => setDiagnostics(true))} />)}
      {children}
      {diagnostics && <DiagnosticsModal onClose={() => setDiagnostics(false)} />}
    </section>
  );
}

function TryFallback({ projectId, changes, digestUnavailable, onOpenDiagnostics }: {
  projectId: string;
  changes: ReturnProject["changes"];
  digestUnavailable: boolean;
  onOpenDiagnostics: () => void;
}) {
  useTeams();
  const team = getTeams().find(item => item.id.toLowerCase() === projectId.toLowerCase());
  const hub = team?.lanes.find(lane => isHubLane(team, lane));
  // Registry paths may be relative. The hub summary resolves them on the host.
  const laneId = hub?.id ?? projectId;
  const stale = useStaleBuild();
  const runtime = projectId.toLowerCase() === "vibesquad" ? stale : null;
  const [checkout, setCheckout] = useState<{ branch?: string; head?: VsCommitMeta }>();
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ teamId: projectId, lane: laneId });
    fetch(`/__vibesquad/brainstorm-summary?${query}`, { signal: controller.signal })
      .then(async response => {
        if (!response.ok) return;
        const { cwd } = await response.json();
        if (typeof cwd !== "string" || !cwd || controller.signal.aborted) return;
        const [status, history] = await Promise.allSettled([vsGitStatus(cwd), vsGitCommits(cwd)]);
        const branch = status.status === "fulfilled" && status.value.isGit
          ? status.value.currentBranch ?? "Detached HEAD" : undefined;
        const head = history.status === "fulfilled" ? history.value.commits?.[0] as VsCommitMeta | undefined : undefined;
        if (!controller.signal.aborted) setCheckout({ branch, head });
      })
      .catch(() => {})
      .finally(() => {
        if (!controller.signal.aborted) setCheckout(previous => previous ?? {});
      });
    return () => controller.abort();
  }, [projectId, laneId]);

  const merges = changes.flatMap(group => group.entries).filter(entry => entry.kind === "merge")
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  return <div className="shell-v2-try-fallback">
    <section>
      <h3>Project checkout</h3>
      {!checkout ? <p role="status">Checking the project checkout…</p>
        : <dl>
          <div><dt>Branch</dt><dd>{checkout.branch ?? "Unavailable"}</dd></div>
          <div><dt>HEAD</dt><dd>{checkout.head ? <>
            <code title={checkout.head.sha}>{checkout.head.shortSha}</code> {checkout.head.subject}
          </> : "Unavailable"}</dd></div>
        </dl>}
      {runtime && <p>VibeSquad runtime build <code>{runtime.built}</code> is {runtime.behind} {runtime.behind === 1 ? "commit" : "commits"} behind <code>{runtime.head}</code>.</p>}
      <div className="shell-v2-try-fallback-actions">
        <details>
          <summary>Register a preview</summary>
          <p>Register a build from your terminal, then attach its web URL using the version ID returned by the first command.</p>
          <p><code>vs version register --project {projectId} --commit &lt;sha&gt;</code></p>
          <p><code>vs evidence register --project {projectId} --kind playable --version &lt;version-id&gt; --uri "&lt;url&gt;"</code></p>
          <p>Choose Refresh to load the preview.</p>
        </details>
        <button type="button" onClick={onOpenDiagnostics}>Open diagnostics</button>
      </div>
    </section>
    <section>
      <h3 id="shell-v2-try-recent-title">Recently landed</h3>
      {merges.length ? <ul tabIndex={0} aria-labelledby="shell-v2-try-recent-title">
        {merges.map((merge, index) => <li key={`${merge.at}:${index}`}>{merge.text}</li>)}
      </ul> : <p>{digestUnavailable ? "Recent merges unavailable." : "No recent merges in the project log."}</p>}
    </section>
  </div>;
}

function TryPreview({ projectId, build, refresh, revision, loading, error, close, reportHits }: {
  projectId: string; build: TryBuild; refresh: () => void; revision: number; loading: boolean; error: boolean; close?: () => void; reportHits: boolean;
}) {
  const [phone, setPhone] = useState(false);
  const [tagging, setTagging] = useState(false);
  const [tag, setTag] = useState<TryTag | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; failed?: boolean } | null>(null);
  const pending = useRef(false);
  const attempt = useRef<{ payload: string; id: string } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (tagging) picker.current?.focus(); }, [tagging]);
  const x = tag ? 100 * tag.clickedPoint.x / tag.viewport.w : 0;
  const y = tag ? 100 * tag.clickedPoint.y / tag.viewport.h : 0;

  function mark(event: MouseEvent<HTMLButtonElement>) {
    const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
    const point = event.detail === 0 ? tagTryPoint(width / 2, height / 2, width, height)
      : tagTryPoint(event.clientX - left, event.clientY - top, width, height);
    if (!point) return;
    setTag(point);
    setTagging(false);
    input.current?.focus();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || loading || tagging || !text.trim()) return;
    pending.current = true;
    setSending(true);
    setFeedback(null);
    try {
      const payload = JSON.stringify([text.trim(), tag]);
      if (attempt.current?.payload !== payload) attempt.current = { payload, id: crypto.randomUUID() };
      const result = await sendTryHit({ projectId, build, text, tag, clientReportId: attempt.current.id });
      attempt.current = null;
      setText("");
      setTag(null);
      setFeedback({ text: result.delivered ? "Hit sent to Bugs." : "Hit filed in the Bugs inbox. Delivery is pending." });
    } catch (cause) {
      setFeedback({ text: cause instanceof TryHitError ? cause.message : "Could not confirm the hit. Send again to retry.", failed: true });
    } finally {
      pending.current = false;
      setSending(false);
    }
  }

  return (
    <>
      <header className="shell-v2-try-header">
        <h2>Try</h2>
        <span className="shell-v2-try-meta" title={build.label}>{build.label}</span>
        <a href={build.href} target="_blank" rel="noopener noreferrer">Open build</a>
        <button type="button" disabled={loading || sending} onClick={() => { setTagging(false); setTag(null); refresh(); }}>Refresh</button>
        <div className="shell-v2-try-size" role="group" aria-label="Preview size">
          <button type="button" aria-pressed={!phone} disabled={sending} onClick={() => { if (phone) setTag(null); setPhone(false); }}>Desktop</button>
          <button type="button" aria-pressed={phone} disabled={sending} onClick={() => { if (!phone) setTag(null); setPhone(true); }}>Phone</button>
        </div>
        {close && <button type="button" onClick={close}>Close Try</button>}
      </header>
      {error && <p className="shell-v2-try-feedback" role="alert">Could not refresh playable results. Showing the last build.</p>}
      <div className="shell-v2-try-stage">
        <div className="shell-v2-try-viewport" data-phone={phone || undefined}>
          <iframe key={revision} src={build.href} title={build.label} sandbox="allow-scripts allow-forms allow-pointer-lock"
            referrerPolicy="no-referrer" inert={tagging} />
          {tagging && <button ref={picker} className="shell-v2-try-picker" type="button" onClick={mark}
            aria-label="Tag a preview spot, or press Enter to tag the center"
            onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setTagging(false); input.current?.focus(); } }} />}
          {tag && <span className="shell-v2-try-marker" style={{ left: `${x}%`, top: `${y}%` }} aria-hidden="true" />}
        </div>
      </div>
      {reportHits && <form className="shell-v2-try-hitbar" onSubmit={submit}>
        <button type="button" aria-pressed={tagging} disabled={loading || sending} onClick={() => setTagging(value => !value)}>
          {tagging ? "Cancel tag" : "Tag a spot"}
        </button>
        {tag && <button type="button" disabled={sending} onClick={() => setTag(null)} title="Clear tag">
          {Math.round(x)}% across · {Math.round(y)}% down ×
        </button>}
        {PRESETS.map(preset => <button key={preset} type="button" disabled={sending} onClick={() => {
          setText(current => current.trim() ? `${preset}. ${current}`.slice(0, TRY_HIT_TEXT_LIMIT) : preset);
          input.current?.focus();
        }}>{preset}</button>)}
        <input ref={input} aria-label="Tell Bugs what's wrong here" placeholder="Tell Bugs what's wrong here"
          maxLength={TRY_HIT_TEXT_LIMIT} value={text} disabled={sending} onChange={event => setText(event.target.value)} />
        <button type="submit" disabled={sending || loading || tagging || !text.trim()}>{sending ? "Sending…" : "Send hit"}</button>
      </form>}
      {feedback && <p className="shell-v2-try-feedback" role={feedback.failed ? "alert" : "status"}>{feedback.text}</p>}
    </>
  );
}
