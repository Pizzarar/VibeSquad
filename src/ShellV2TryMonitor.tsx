import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { DiagnosticsModal } from "./DiagnosticsModal";
import { fetchReturnDigest, type ReturnProject } from "./returnDigest";
import { getTeams, isHubLane, useTeams } from "./teams";
import { isStaleBuildUnknown, staleBuildReasonLabel, useStaleBuild } from "./userName";
import { vsGitCommits, vsGitStatus, type VsCommitMeta } from "./vsGit";
import { subscribeBugsHits } from "./shellV2BugsHits";
import { openOneChat } from "./openOneChat";
import { prefillOverlordChat } from "./prefillOverlordChat";
import { StationSubbar, useStationMockFrame } from "./ShellV2StationFrame";
import {
  agoText, buildKeepRef, defaultMarkText, fetchTryOptions, fixesText, formatPlayed, keepTry, landedInBuild, listTryBuilds,
  markKeepRef, placeHref, plainLanding, previousBuild, readTryPlace, reopenTryMark,
  selectTryBuild, sendTryHit, shapeFromDrag, shapeSpot, startTryOption, stillCrop, stopTryOption, tagTryPoint, TryHitError,
  type TryBucket, type TryBuild, type TryBuildEntry, type TryMark, type TryOption, type TryPlace, type TryPoint, type TryShape, type TryTag,
} from "./shellV2TryMonitorLogic";
import { TrySandboxedFrame, useTryFrameHref, useTrySaveVault } from "./TryFrameStage";
import {
  canJumpToTarget, describeMarkReturn, fetchTryMarksWithBookmarks, getUnresolvedSessionMarks,
  isSamePlace, isUnresolvedStatus, markSessionScope, resolveTryMarkTarget,
  type TryFrameTarget, type TryMarkBookmark,
} from "./trySessionReturn";
import { TryMarkFrameMeta, TrySessionReturnBar } from "./TrySessionReturnBar";
import "./shellV2TryMonitor.css";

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

type TryPanelProps = { projectId: string | null; close?: () => void; children?: ReactNode; reportHits?: boolean; onOpenDiagnostics?: () => void };

/** The final-mock Try page inside the shared window frame. Everywhere else (skin off, the Try dialog) the plain monitor. */
export function ShellV2TryPanel(props: TryPanelProps) {
  const inMockFrame = useStationMockFrame();
  return inMockFrame && props.projectId
    ? <TryMockPage key={props.projectId} projectId={props.projectId} reportHits={props.reportHits ?? true} />
    : <TryPlainPanel {...props} />;
}

function TryPlainPanel({ projectId, close, children, reportHits = true, onOpenDiagnostics }: TryPanelProps) {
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
      {runtime && (isStaleBuildUnknown(runtime)
        ? <p>VibeSquad runtime build freshness unknown ({staleBuildReasonLabel(runtime.reason)}).</p>
        : <p>VibeSquad runtime build <code>{runtime.built}</code> is {runtime.behind} {runtime.behind === 1 ? "commit" : "commits"} behind <code>{runtime.head}</code>.</p>)}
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
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; failed?: boolean } | null>(null);
  const pending = useRef(false);
  const attempt = useRef<{ payload: string; id: string } | null>(null);
  const picker = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (tagging) picker.current?.focus(); }, [tagging]);
  const x = tag ? 100 * tag.clickedPoint.x / tag.viewport.w : 0;
  const y = tag ? 100 * tag.clickedPoint.y / tag.viewport.h : 0;

  function mark(event: MouseEvent<HTMLButtonElement>) {
    const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
    if (pending.current) return;
    const point = event.detail === 0 ? tagTryPoint(width / 2, height / 2, width, height)
      : tagTryPoint(event.clientX - left, event.clientY - top, width, height);
    if (!point) return;
    setTag(point);
    setTagging(false);
    void pin(point);
  }

  /** A tag IS the hit: it files a pinned hit with an auto text and no text box. A failed send keeps the tag for "Retry pin". */
  async function pin(point: TryTag) {
    if (pending.current || loading) return;
    pending.current = true;
    setSending(true);
    setFeedback(null);
    try {
      const text = `Pinned at ${Math.round(100 * point.clickedPoint.x / point.viewport.w)}% across, ${Math.round(100 * point.clickedPoint.y / point.viewport.h)}% down`;
      const payload = JSON.stringify([text, point]);
      if (attempt.current?.payload !== payload) attempt.current = { payload, id: crypto.randomUUID() };
      const result = await sendTryHit({ projectId, build, text, tag: point, clientReportId: attempt.current.id });
      attempt.current = null;
      setTag(current => current === point ? null : current);
      setFeedback({ text: result.delivered ? "Hit sent to Bugs." : "Hit filed in the Bugs inbox. Delivery is pending." });
    } catch (cause) {
      setFeedback({ text: cause instanceof TryHitError ? cause.message : "Couldn't confirm the pin was filed. Press Retry pin.", failed: true });
    } finally {
      pending.current = false;
      setSending(false);
    }
  }

  const frameTarget = useTryFrameHref(projectId, build);
  const frameHref = frameTarget.href;

  return (
    <>
      <header className="shell-v2-try-header">
        <h2>Try</h2>
        <span className="shell-v2-try-meta" title={build.label}>{build.label}</span>
        {!frameTarget.relay && <a href={frameHref ?? build.href} target="_blank" rel="noopener noreferrer">Open build</a>}
        <button type="button" disabled={loading || sending} onClick={() => { setTagging(false); setTag(null); frameTarget.retry(); refresh(); }}>Refresh</button>
        <div className="shell-v2-try-size" role="group" aria-label="Preview size">
          <button type="button" aria-pressed={!phone} disabled={sending} onClick={() => { if (phone) setTag(null); setPhone(false); }}>Desktop</button>
          <button type="button" aria-pressed={phone} disabled={sending} onClick={() => { if (!phone) setTag(null); setPhone(true); }}>Phone</button>
        </div>
        {close && <button type="button" onClick={close}>Close Try</button>}
      </header>
      {error && <p className="shell-v2-try-feedback" role="alert">Could not refresh playable results. Showing the last build.</p>}
      {frameTarget.relay && !frameTarget.pending && !frameHref && (
        <p className="shell-v2-try-feedback" role="status">
          Couldn't open this build from here. <button type="button" onClick={frameTarget.retry}>Try again</button>
        </p>
      )}
      <div className="shell-v2-try-stage">
        <div className="shell-v2-try-viewport" data-phone={phone || undefined}>
          {frameHref && <TrySandboxedFrame key={revision} src={frameHref} title={build.label} inert={tagging} expiresAt={frameTarget.expiresAt} onRetry={frameTarget.retry} />}
          {tagging && !sending && <button ref={picker} className="shell-v2-try-picker" type="button" onClick={mark}
            aria-label="Tag a preview spot, or press Enter to tag the center"
            onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setTagging(false); } }} />}
          {tag && <span className="shell-v2-try-marker" style={{ left: `${x}%`, top: `${y}%` }} aria-hidden="true" />}
        </div>
      </div>
      {reportHits && <div className="shell-v2-try-hitbar">
        <button type="button" aria-pressed={tagging} disabled={loading || sending} onClick={() => setTagging(value => !value)}>
          {tagging ? "Cancel tag" : "Tag a spot"}
        </button>
        {tag && !sending && <button type="button" onClick={() => void pin(tag)}>Retry pin</button>}
        {tag && !sending && <button type="button" onClick={() => { attempt.current = null; setTag(null); setFeedback(null); }} title="Clear tag">
          {Math.round(x)}% across · {Math.round(y)}% down ×
        </button>}
        {sending && <button type="button" disabled>Sending…</button>}
        {tagging && !sending && <span className="shell-v2-try-armed">Click the preview to send a pin to Bugs.</span>}
      </div>}
      {feedback && <p className="shell-v2-try-feedback" role={feedback.failed ? "alert" : "status"}>{feedback.text}</p>}
    </>
  );
}

const DIGEST_POLL_MS = 60_000;
const MARKS_POLL_MS = 20_000;
const OPTIONS_POLL_MS = 30_000;
const BUILDING_POLL_MS = 3_000;
const MARKS_SHOWN = 12;
/** The line down to the note box is `reach` long, as in the mock, and shrinks to `gap` when the stage is short. */
const COMPOSER = { width: 300, height: 170, gap: 40, reach: 128 };

type Size = { w: number; h: number };
type Draft = { shape: TryShape; from: TryPoint; to: TryPoint; at: number; text: string; still: string | null; spot: TryPlace | null };
type Feedback = { text: string; failed?: boolean };
type Session = { id: string; startedAt: number | null };
type Recognizer = {
  lang: string; interimResults: boolean; start(): void; stop(): void;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null; onend: (() => void) | null;
};

const speechCtor = () => {
  const w = window as unknown as { SpeechRecognition?: new () => Recognizer; webkitSpeechRecognition?: new () => Recognizer };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};
const newSession = (): Session => ({ id: crypto.randomUUID(), startedAt: null });
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : "That didn't work. Try again.";

const TOOLS: { id: TryShape | "play"; label: string; icon: ReactNode }[] = [
  { id: "play", label: "Play", icon: <path d="M6 3v14l10-7z" fill="currentColor" stroke="none" /> },
  { id: "mark", label: "Mark", icon: <path d="M10 2v5M10 13v5M2 10h5M13 10h5" /> },
  { id: "circle", label: "Circle", icon: <circle cx="10" cy="10" r="7" shapeRendering="auto" /> },
  { id: "arrow", label: "Arrow", icon: <path d="M3 17L16 4M8 4h8v8" /> },
  { id: "note", label: "Note", icon: <path d="M3 3h14v10H9l-4 4v-4H3z" /> },
];

function ToolIcon({ children }: { children: ReactNode }) {
  return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" shapeRendering="crispEdges" fill="none" stroke="currentColor" strokeWidth="2">{children}</svg>;
}

/** One mark's drawing, in pixels of the box it sits in. */
function MarkDrawing({ mark, size, ring }: { mark: { shape: TryShape; from: TryPoint; to: TryPoint }; size: Size; ring: number }) {
  const x1 = mark.from.x * size.w, y1 = mark.from.y * size.h, x2 = mark.to.x * size.w, y2 = mark.to.y * size.h;
  if (mark.shape === "mark") return <rect x={x1 - ring} y={y1 - ring} width={2 * ring} height={2 * ring} />;
  if (mark.shape === "note") return <circle cx={x1} cy={y1} r={ring / 8} fill="currentColor" />;
  if (mark.shape === "circle") return <ellipse cx={(x1 + x2) / 2} cy={(y1 + y2) / 2} rx={Math.abs(x2 - x1) / 2} ry={Math.abs(y2 - y1) / 2} />;
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const head = [2.6, -2.6].map(turn => `${x2 + ring / 2 * Math.cos(angle + turn)} ${y2 + ring / 2 * Math.sin(angle + turn)}`);
  return <path d={`M${x1} ${y1}L${x2} ${y2}M${head[0]}L${x2} ${y2}L${head[1]}`} />;
}

function ElapsedText({ since }: { since?: string }) {
  const [now, setNow] = useState(() => Date.now());
  const [fallbackStart] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const startMs = since && Number.isFinite(Date.parse(since)) ? Date.parse(since) : fallbackStart;
  const elapsed = Math.max(0, Math.floor((now - startMs) / 1000));
  return <>{formatPlayed(elapsed)} elapsed</>;
}

/** Everything the owner could try, started or not. */
function TryPicker({ options, currentId, starting, stopping, error, search, onSearch, onOpen, onStart, onStop }: {
  options: TryOption[]; currentId?: string; starting: string | null; stopping: string | null; error: string | null;
  search: string; onSearch: (value: string) => void;
  onOpen: (option: TryOption) => void; onStart: (option: TryOption) => void; onStop: (option: TryOption) => void;
}) {
  return <section className="try-mock-picks" aria-label="Pick something to try">
    <h3 className="mock-px">Pick something to try</h3>
    <p>Each one opens as its own copy. What you use every day keeps running.</p>
    <div className="try-mock-search">
      <input type="search" value={search} maxLength={120} aria-label="Search branches" placeholder="Search branches…"
        onChange={event => onSearch(event.target.value)} />
      {search && <button type="button" className="mock-t" onClick={() => onSearch("")}>Clear</button>}
    </div>
    {error && <p role="alert">{error}</p>}
    {options.length === 0 ? (
      <p className="try-mock-quiet" role="status">{search.trim() ? `No branches match “${search.trim()}”.` : "No branches to try yet."}</p>
    ) : (
      <ul>{options.map(option => {
        const busy = option.state === "building" || starting === option.ref;
        const open = option.state === "running";
        const isStopping = stopping === option.ref;
        const age = agoText(option.updatedAt);
        const isStaleLocal = (option.behindBase ?? 0) > 0 || option.behindBaseUnknown === true;
        const label = option.landed ? "newest version" : isStaleLocal ? `local ${option.ref}` : option.title;
        return <li key={option.ref}>
          <div>
            <b>
              {option.landed ? (age ? `Newest version, ${age}` : "Newest version") : isStaleLocal ? `Local ${option.ref}` : option.title}
              {open && <span className="try-mock-pill" data-state="running">Ready to play</span>}
              {busy && <span className="try-mock-pill" data-state="building">Building</span>}
              {option.state === "failed" && <span className="try-mock-pill" data-state="failed">Failed</span>}
            </b>
            <span role={busy ? "status" : undefined}>{busy ? <>Building… usually about 30 seconds · <ElapsedText since={option.startedAt} /></>
              : option.state === "failed" ? `${option.ref} · ${option.error}`
              : option.behindBaseUnknown ? `${age ? `${age} · ` : ""}update count unknown · ${option.ref}`
              : isStaleLocal ? `${age ? `${age} · ` : ""}${option.behindBase} ${option.behindBase === 1 ? "commit" : "commits"} behind · ${option.ref}`
              : option.landed ? `${option.title} · ${option.ref}${option.behindUnknown ? " · update check unknown" : ""}`
              : `${option.ref} · ${age}${option.behindUnknown ? " · update check unknown" : ""}`}</span>
          </div>
          {(open || busy) && <button type="button" className="mock-t" disabled={isStopping} aria-label={`Stop ${label}`}
            onClick={() => onStop(option)}>{isStopping ? "Stopping…" : "Stop"}</button>}
          {open && option.versionId === currentId ? <span>Open now</span>
            : <button type="button" className={open ? "mock-b1" : "mock-b2"} disabled={busy || isStopping} aria-label={`${open ? "Open" : "Try"} ${label}`}
              onClick={() => (open ? onOpen : onStart)(option)}>{busy ? "Building…" : open ? "Open" : option.state === "failed" ? "Try again" : "Build and try"}</button>}
        </li>;
      })}</ul>
    )}
  </section>;
}

const ASK_FOR_BUILD = "Make a version of this project I can open in the browser from the Try page.";

/** No build and nothing that can become one, such as a game made in an engine. */
function TryNothingYet({ changes, unavailable }: { changes: ReturnProject["changes"]; unavailable: boolean }) {
  const [note, setNote] = useState<string | null>(null);
  const finished = changes.flatMap(group => group.entries).filter(entry => entry.kind === "merge")
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).flatMap(entry => plainLanding(entry.text) ?? []).slice(0, 8);
  async function ask() {
    const target = await openOneChat();
    if (!target) { setNote("The chat did not open, so nothing was added. Open the chat on the right and try again."); return; }
    prefillOverlordChat(target, ASK_FOR_BUILD);
    setNote("Added to the chat. Nothing was sent.");
  }
  return <div className="try-mock-picks" data-testid="try-nothing-yet">
    {!unavailable && <>
      <h3 className="mock-px">No browser version yet</h3>
      <p>Try opens web pages and web games. A game that runs in its own window can’t open here yet. <span className="try-mock-soon">Coming soon</span></p>
      <button type="button" className="mock-b1" onClick={() => void ask()}>Ask Overlord for a browser version</button>
      {note && <p role="status">{note}</p>}
    </>}
    {finished.length > 0 && <>
      <h3 className="mock-px">Recently finished</h3>
      <ul>{finished.map((text, index) => <li key={index}><div>{text}</div></li>)}</ul>
    </>}
  </div>;
}

function StageMark({ n, label, mark, size, bucket, ghost, shift }: {
  shift?: [number, number];
  n: number; label?: string; mark: { shape: TryShape; from: TryPoint; to: TryPoint }; size: Size; bucket: TryBucket | "draft" | null; ghost?: boolean;
}) {
  const ring = Math.min(64, size.w * 0.065);
  const spot = shapeSpot(mark);
  // An arrow is labelled at its tail so the label never covers what it points at.
  const [x, y] = mark.shape === "arrow" ? [mark.from.x * size.w, mark.from.y * size.h]
    : mark.shape === "circle" ? [Math.max(mark.from.x, mark.to.x) * size.w, Math.min(mark.from.y, mark.to.y) * size.h]
      : mark.shape === "mark" ? [spot.x * size.w - ring, spot.y * size.h - ring] : [spot.x * size.w, spot.y * size.h];
  return <div className="try-mock-mark" data-bucket={bucket ?? undefined} data-ghost={ghost || undefined}
    style={shift && { transform: `translate(${shift[0]}px, ${shift[1]}px)` }}>
    <svg aria-hidden="true" width={size.w} height={size.h}><MarkDrawing {...{ mark, size, ring }} /></svg>
    <span className="try-mock-mark-label" style={{ "--mark-x": `${Math.max(0, x - 11)}px`, top: Math.max(0, Math.min(y - 11, size.h - 24)) } as CSSProperties}>
      <span className="mock-chip">{n}</span>{label && <span className="try-mock-mark-text">{label}</span>}
    </span>
  </div>;
}

function SessionStrip({ session, marks, draft, badge, trailing, unresolvedIds, returnBar, onShow }: {
  session: Session; marks: TryMark[]; draft: { n: number; at: number } | null; badge?: ReactNode; trailing?: ReactNode;
  unresolvedIds?: ReadonlySet<string>; returnBar?: ReactNode; onShow: (cardId: string) => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!session.startedAt) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [session.startedAt]);
  const played = session.startedAt ? Math.max(0, (now - session.startedAt) / 1000) : 0;
  // Leave some empty track ahead of now, as the mock does.
  const span = Math.max(60, played / 0.867);
  const left = (at: number) => `${100 * Math.min(1, at / span)}%`;
  return <section className="try-mock-session" aria-label="This session">
    <div className="try-mock-session-head">
      <b>This session</b>
      {badge}
      <span>{session.startedAt ? `${formatPlayed(played)} since it loaded` : "Loading the build…"}</span>
      {trailing && <div className="try-mock-session-actions">{trailing}</div>}
    </div>
    {returnBar}
    <div className="try-mock-track">
      <span className="try-mock-track-fill" style={{ width: left(played) }} />
      <span className="try-mock-track-head" style={{ left: left(played) }} />
      {marks.map(({ cardId, n, bucket, mark }) => mark && <button key={cardId} type="button" className="try-mock-flag" data-bucket={bucket ?? undefined}
        data-unresolved={unresolvedIds?.has(cardId) || undefined}
        style={{ left: left(mark.at ?? 0) }}
        aria-label={unresolvedIds?.has(cardId)
          ? `Show unresolved mark ${n}, made at ${formatPlayed(mark.at ?? 0)}`
          : `Show mark ${n}, made at ${formatPlayed(mark.at ?? 0)}`}
        onClick={() => onShow(cardId)}>{n}</button>)}
      {draft && <span className="try-mock-flag" data-bucket="draft" style={{ left: left(draft.at) }} aria-hidden="true">{draft.n}</span>}
    </div>
  </section>;
}

function useElementSize() {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [size, setSize] = useState<Size>({ w: 0, h: 0 });
  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => setSize({ w: element.clientWidth, h: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return { element, setElement, size };
}

function TryMockPage({ projectId, reportHits }: { projectId: string; reportHits: boolean }) {
  const [builds, setBuilds] = useState<TryBuildEntry[] | null>(null);
  const [changes, setChanges] = useState<ReturnProject["changes"]>([]);
  const [error, setError] = useState(false);
  const [build, setBuild] = useState<TryBuildEntry | null>(null);
  /** The newest build the owner has already seen or put off. Anything newer raises the bar. */
  const [seenNewest, setSeenNewest] = useState<string | null>(null);
  const [marks, setMarks] = useState<TryMark[] | null>(null);
  const [markBookmarks, setMarkBookmarks] = useState<Record<string, TryMarkBookmark>>({});
  const [marksError, setMarksError] = useState(false);
  const [checking, setChecking] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const [options, setOptions] = useState<TryOption[]>([]);
  const [optionsRevision, setOptionsRevision] = useState(0);
  const [branchSearch, setBranchSearch] = useState("");
  const [starting, setStarting] = useState<string | null>(null);
  const [stopping, setStopping] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const building = options.some(option => option.state === "building");
  const wasBuilding = useRef(false);

  useEffect(() => {
    let controller: AbortController | null = null;
    const load = () => {
      controller?.abort();
      const current = controller = new AbortController();
      setChecking(true);
      fetchReturnDigest({ project: projectId, portfolio: true, signal: current.signal }).then(digest => {
        if (current.signal.aborted) return;
        const next = listTryBuilds(digest, projectId);
        setBuilds(next);
        setChanges(digest.projects.find(project => project.projectId.toLowerCase() === projectId.toLowerCase())?.changes ?? []);
        setError(false);
        // Only the first build loads by itself. Later ones wait for Switch, so polling never reloads what is running.
        setBuild(running => running ?? next[0] ?? null);
        setSeenNewest(seen => seen ?? next[0]?.versionId ?? null);
      }).catch(() => { if (!current.signal.aborted) setError(true); })
        .finally(() => { if (!current.signal.aborted) setChecking(false); });
    };
    load();
    const timer = setInterval(() => { if (!document.hidden) load(); }, DIGEST_POLL_MS);
    return () => { clearInterval(timer); controller?.abort(); };
  }, [projectId, revision]);

  useEffect(() => {
    const controller = new AbortController();
    const load = () => fetchTryOptions(projectId, controller.signal, undefined, branchSearch).then(next => {
      if (!controller.signal.aborted) setOptions(next);
    }).catch(() => { /* The builds already listed still work, and the next check may succeed. */ });
    const debounce = branchSearch.trim() ? setTimeout(load, 150) : null;
    if (!debounce) void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, building ? BUILDING_POLL_MS : OPTIONS_POLL_MS);
    return () => { if (debounce) clearTimeout(debounce); clearInterval(timer); controller.abort(); };
  }, [projectId, building, optionsRevision, branchSearch]);
  useEffect(() => {
    if (wasBuilding.current && !building) refresh();
    wasBuilding.current = building;
  }, [building, refresh]);

  async function start(option: TryOption) {
    if (starting) return;
    setStarting(option.ref);
    setStartError(null);
    try {
      await startTryOption(projectId, option.ref);
      setOptions(current => current.map(item => item.ref === option.ref ? { ...item, state: "building" } : item));
      setOptionsRevision(value => value + 1);
    } catch (cause) {
      setStartError(errorText(cause));
    } finally {
      setStarting(null);
    }
  }

  async function stop(option: TryOption) {
    if (stopping) return;
    setStopping(option.ref);
    setStartError(null);
    try {
      await stopTryOption(projectId, option.ref);
      setOptions(current => current.map(item => item.ref === option.ref ? { ...item, state: "ready", versionId: undefined, startedAt: undefined, error: undefined } : item));
      if (build && option.versionId && build.versionId === option.versionId) setBuild(null);
      setOptionsRevision(value => value + 1);
      refresh();
    } catch (cause) {
      setStartError(errorText(cause));
    } finally {
      setStopping(null);
    }
  }

  useEffect(() => {
    let controller: AbortController | null = null;
    const load = () => {
      controller?.abort();
      const current = controller = new AbortController();
      fetchTryMarksWithBookmarks(projectId, current.signal).then(next => {
        if (current.signal.aborted) return;
        setMarks(next.marks);
        setMarkBookmarks(next.bookmarks);
        setMarksError(false);
      }).catch(() => { if (!current.signal.aborted) setMarksError(true); });
    };
    load();
    const timer = setInterval(() => { if (!document.hidden) load(); }, MARKS_POLL_MS);
    const unsubscribe = subscribeBugsHits(projectId, load);
    return () => { clearInterval(timer); unsubscribe(); controller?.abort(); };
  }, [projectId]);

  if (!build) {
    const loading = !builds && !error;
    return <section className="try-mock-empty" aria-label="Try monitor" data-testid="shell-v2-try-monitor">
      <header>
        <span role="status">{loading ? "Checking for a playable build…" : error ? "Could not check for a playable build."
          : options.length ? "Nothing is open yet." : "There is nothing to open here yet."}</span>
        {!loading && <button type="button" className="mock-b2" disabled={checking} onClick={refresh}>{error ? "Retry" : "Refresh"}</button>}
      </header>
      {!loading && ((options.length > 0 || branchSearch.trim().length > 0) ? <TryPicker {...{ options, starting, stopping }} search={branchSearch} onSearch={setBranchSearch} error={startError} onOpen={refresh} onStart={option => void start(option)} onStop={option => void stop(option)} />
        : <TryNothingYet changes={changes} unavailable={error} />)}
    </section>;
  }
  return <TryMockStage {...{ projectId, reportHits, changes, marks, markBookmarks, marksError, error, refresh, options, starting, stopping, startError }} branchSearch={branchSearch} onBranchSearch={setBranchSearch} onStart={start} onStop={stop} builds={builds ?? [build]}
    build={builds?.find(item => item.versionId === build.versionId) ?? build}
    newBuild={builds?.[0] && builds[0].versionId !== seenNewest && builds[0].versionId !== build.versionId ? builds[0] : null}
    onLater={() => setSeenNewest(builds?.[0]?.versionId ?? null)}
    onSwitch={next => { setBuild(next); setSeenNewest(builds?.[0]?.versionId ?? null); }} />;
}

function TryMockStage({ projectId, reportHits, build, builds, changes, marks, markBookmarks, marksError, error, newBuild, refresh, options, starting, stopping, startError, branchSearch, onBranchSearch, onStart, onStop, onLater, onSwitch }: {
  options: TryOption[]; starting: string | null; stopping: string | null; startError: string | null; branchSearch: string; onBranchSearch: (value: string) => void; onStart: (option: TryOption) => Promise<void>; onStop: (option: TryOption) => Promise<void>;
  projectId: string; reportHits: boolean; build: TryBuildEntry; builds: TryBuildEntry[]; changes: ReturnProject["changes"];
  marks: TryMark[] | null; markBookmarks: Record<string, TryMarkBookmark>; marksError: boolean; error: boolean; newBuild: TryBuildEntry | null;
  refresh: () => void; onLater: () => void; onSwitch: (build: TryBuildEntry) => void;
}) {
  const [session, setSession] = useState(newSession);
  const [tool, setTool] = useState<TryShape | "play">("play");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [drag, setDrag] = useState<{ start: TryPoint; end: TryPoint } | null>(null);
  const [sending, setSending] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [listening, setListening] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [shownCard, setShownCard] = useState<string | null>(null);
  const [phone, setPhone] = useState(false);
  const [compare, setCompare] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [kept, setKept] = useState<string[]>([]);
  const [saving, setSaving] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  /** Where the build says it is now, and where it was last sent. `visit` reopens the frame even at an address it already had. */
  const [here, setHere] = useState<TryPlace | null>(null);
  const [sent, setSent] = useState<{ to: TryPlace | null; visit: number }>({ to: null, visit: 0 });
  const [putOff, setPutOff] = useState("");
  const [confirmReset, setConfirmReset] = useState(false);
  const [resettingSave, setResettingSave] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [marksExpanded, setMarksExpanded] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const compareFrame = useRef<HTMLIFrameElement>(null);
  const getMainWindow = useCallback(() => frame.current?.contentWindow, []);
  const getCompareWindow = useCallback(() => compareFrame.current?.contentWindow, []);
  const onTryMessage = useCallback((event: MessageEvent) => {
    // The frame has no origin of its own, so the window it came from is the only thing to check.
    if (!frame.current || event.source !== frame.current.contentWindow || event.data?.vsTry !== 1) return;
    const next = readTryPlace(event.data);
    if (next) setHere(next);
  }, []);
  const { resetProjectSave } = useTrySaveVault({
    projectId,
    getMainWindow,
    getCompareWindow,
    onMessage: onTryMessage,
  });
  const { element: screen, setElement: setScreen, size } = useElementSize();
  const page = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLButtonElement>(null);
  const play = useRef<HTMLButtonElement>(null);
  const note = useRef<HTMLTextAreaElement>(null);
  const recognizer = useRef<Recognizer | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const busy = useRef(false);
  const mounted = useRef(true);
  const asideScrollRaf = useRef<number | null>(null);
  const returnBarHadFocus = useRef(false);
  const attempt = useRef<{ payload: string; id: string; tag: TryTag | null } | null>(null);

  const cancelAsideScroll = useCallback(() => {
    if (asideScrollRaf.current !== null) {
      cancelAnimationFrame(asideScrollRaf.current);
      asideScrollRaf.current = null;
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const onFs = () => setIsFullscreen(document.fullscreenElement === page.current);
    document.addEventListener("fullscreenchange", onFs);
    return () => {
      mounted.current = false;
      cancelAsideScroll();
      document.removeEventListener("fullscreenchange", onFs);
      hush();
      stream.current?.getTracks().forEach(track => track.stop());
    };
  }, [cancelAsideScroll]);
  useEffect(() => { if (tool !== "play") picker.current?.focus(); }, [tool]);
  const drafting = draft !== null;
  const holding = tool !== "play" || drafting;
  const tell = (message: { freeze?: boolean; scroll?: [number, number] }) => frame.current?.contentWindow?.postMessage({ vsTry: 1, ...message }, "*");
  const talks = here !== null;
  useEffect(() => { if (talks) tell({ freeze: holding }); }, [talks, holding]);
  const wasDrafting = useRef(false);
  useEffect(() => {
    // Play is disabled while a mark is open, so hand focus back only once it is not.
    if (wasDrafting.current && !drafting) play.current?.focus();
    wasDrafting.current = drafting;
  }, [drafting]);
  useEffect(() => { if (drafting && !capturing) note.current?.focus(); }, [drafting, capturing]);

  const index = builds.findIndex(item => item.versionId === build.versionId);
  const previous = previousBuild(builds, build);
  const landed = landedInBuild(changes, build, previous);
  const baseKeptRefs = builds[index]?.keptRefs ?? build.keptRefs;
  const keptRefs = useMemo(() => [...baseKeptRefs, ...kept], [baseKeptRefs, kept]);
  const nextNumber = (marks?.length ?? 0) + 1;
  const sessionMarks = (marks ?? []).filter(item => item.mark?.session === session.id);
  const unresolvedItems = useMemo(
    () => getUnresolvedSessionMarks(marks, session.id, keptRefs, markBookmarks),
    [marks, session.id, keptRefs, markBookmarks],
  );
  const unresolvedIds = useMemo(
    () => new Set(unresolvedItems.map(item => item.mark.cardId)),
    [unresolvedItems],
  );
  const prevUnresolvedCount = useRef(unresolvedItems.length);
  useEffect(() => {
    const prev = prevUnresolvedCount.current;
    prevUnresolvedCount.current = unresolvedItems.length;
    if (
      prev > 0
      && unresolvedItems.length === 0
      && returnBarHadFocus.current
      && (!document.activeElement || document.activeElement === document.body)
    ) {
      returnBarHadFocus.current = false;
      const fallback = (!play.current?.disabled ? play.current : null)
        ?? page.current?.querySelector<HTMLButtonElement>(".try-mock-flag:not(:disabled)")
        ?? page.current?.querySelector<HTMLButtonElement>(".try-mock-aside button:not(:disabled)");
      fallback?.focus();
    }
  }, [unresolvedItems.length]);
  const shown = marks?.find(item => item.cardId === shownCard) ?? null;
  const listed = showAll ? marks ?? [] : (marks ?? []).slice(-MARKS_SHOWN);
  const option = options.find(item => build.branch ? item.ref === build.branch : item.versionId === build.versionId);
  const rebuilding = option?.state === "building" || (starting !== null && starting === option?.ref);
  const nextFixes = (option?.nextFixes ?? []).filter(id => !build.fixes.includes(id));
  const offer = !newBuild && option && (rebuilding || nextFixes.some(id => marks?.some(item => item.cardId === id)) && putOff !== nextFixes.join()) ? option : null;
  const frameTarget = useTryFrameHref(projectId, build, true, sent.visit);
  const previousTarget = useTryFrameHref(projectId, previous, compare, sent.visit);
  const loads = frameTarget.pending || Boolean(frameTarget.href);
  const shiftOf = (mark: NonNullable<TryMark["mark"]>): [number, number] | undefined => here && mark.scroll ? [mark.scroll[0] - here.scroll[0], mark.scroll[1] - here.scroll[1]] : undefined;
  const onThisPage = (mark: TryMark["mark"]) => Boolean(mark) && (!here || !mark!.place || mark!.place === here.place);
  const locked = drafting || sending;
  const lockTitle = drafting ? "Send or discard your mark first" : undefined;

  const isReloadedTarget = (target: TryFrameTarget | null): boolean => Boolean(
    target
    && sent.visit > 0
    && canJumpToTarget(target)
    && isSamePlace(sent.to, target.place),
  );
  /** Stop dictation and drop anything it still wants to say. */
  function hush() {
    const current = recognizer.current;
    recognizer.current = null;
    if (!current) return;
    current.onresult = current.onerror = current.onend = null;
    current.stop();
    setListening(false);
  }
  function clearShown() {
    cancelAsideScroll();
    setShownCard(null);
  }
  function revealMarkInAside(item: TryMark) {
    if (!showAll && marks && marks.length > MARKS_SHOWN) {
      const pos = marks.findIndex(other => other.cardId === item.cardId);
      if (pos >= 0 && pos < marks.length - MARKS_SHOWN) setShowAll(true);
    }
  }
  /** Open the frame again at `to`, or at the start. */
  function visit(to: TryPlace | null) {
    cancelAsideScroll();
    setHere(null);
    setSent(current => ({ to, visit: current.visit + 1 }));
  }
  function showMark(item: TryMark, { focusAside = false }: { focusAside?: boolean } = {}) {
    setTool("play");
    setCompare(false);
    setPicking(false);
    setShownCard(item.cardId);
    revealMarkInAside(item);
    cancelAsideScroll();
    if (focusAside) {
      asideScrollRaf.current = requestAnimationFrame(() => {
        asideScrollRaf.current = null;
        if (!mounted.current) return;
        const cardEl = page.current?.querySelector(`.try-mock-marks article[aria-label="Mark ${item.n}"]`);
        cardEl?.scrollIntoView?.({ block: "nearest" });
      });
    }
    const target = resolveTryMarkTarget(item, markBookmarks[item.cardId]);
    // Never implicitly reload a non-reporting frame (`here === null`): doing so wipes live game state.
    if (!canJumpToTarget(target) || !here) return;
    const spot = target.place;
    if (spot.place !== here.place) visit(spot);
    else if (spot.scroll.join() !== here.scroll.join()) tell({ scroll: spot.scroll });
  }
  /** Explicit user action to reload the frame at a saved path or bookmark when live reporting is unavailable. */
  function openSavedPath(item: TryMark) {
    const target = resolveTryMarkTarget(item, markBookmarks[item.cardId]);
    if (!canJumpToTarget(target) || !frameTarget.href) return;
    setTool("play");
    setCompare(false);
    setPicking(false);
    setShownCard(item.cardId);
    revealMarkInAside(item);
    visit(target.place);
  }
  function restart(to: TryPlace | null = null) {
    visit(to);
    setSession(newSession());
    setTool("play");
    setShownCard(null);
    setFeedback(null);
  }
  async function resetSave() {
    if (resettingSave) return;
    setResettingSave(true);
    setConfirmReset(false);
    try {
      await resetProjectSave();
      restart(null);
      if (mounted.current) setFeedback({ text: "Save reset for this project." });
    } catch {
      if (mounted.current) setFeedback({ text: "Could not reset the save. Try again.", failed: true });
    } finally {
      if (mounted.current) setResettingSave(false);
    }
  }
  function switchTo(next: TryBuildEntry) {
    if (locked) return;
    setPicking(false);
    // A newer build of the same work opens where the owner already was.
    if (next.versionId !== build.versionId) { restart(next.branch && next.branch === build.branch ? here : null); setCompare(false); setKept([]); }
    onSwitch(next);
  }
  function endDraft() {
    hush();
    attempt.current = null;
    setDraft(null);
    setTool("play");
  }
  const playedNow = () => session.startedAt ? Math.floor((Date.now() - session.startedAt) / 1000) : 0;
  function place(shape: TryShape, start: TryPoint, end: TryPoint) {
    const drawn = shapeFromDrag(shape, start, end);
    if (!drawn || sending) return;
    setFeedback(null);
    clearShown();
    setDraft(current => ({ text: "", still: null, at: playedNow(), spot: here, ...current, shape, ...drawn }));
  }
  function pointAt(event: PointerEvent<HTMLElement>): TryPoint {
    const box = event.currentTarget.getBoundingClientRect();
    return { x: (event.clientX - box.left) / box.width, y: (event.clientY - box.top) / box.height };
  }

  function dictate() {
    if (listening) { recognizer.current?.stop(); return; }
    const Speech = speechCtor();
    if (!Speech) return;
    if (!draft) {
      setTool("note");
      place("note", { x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 });
    }
    const next = new Speech();
    next.lang = navigator.language || "en-US";
    next.interimResults = false;
    next.onresult = event => {
      const said = Array.from(event.results, result => result[0].transcript).join(" ").trim();
      setDraft(current => current && { ...current, text: `${current.text}${current.text && !/\s$/.test(current.text) ? " " : ""}${said}` });
    };
    next.onerror = () => setFeedback({ text: "Couldn't hear you. Type the note, or try Dictate again.", failed: true });
    next.onend = () => { recognizer.current = null; setListening(false); };
    recognizer.current = next;
    setListening(true);
    try {
      next.start();
    } catch {
      hush();
      setFeedback({ text: "Dictation couldn't start. Type the note instead.", failed: true });
    }
  }

  /** Runs only from the "Take a still" click. The browser then asks what to share, and the owner sees the still before it is sent. */
  async function takeStill() {
    if (busy.current || !screen) return;
    busy.current = true;
    setFeedback(null);
    try {
      const options = { video: { displaySurface: "browser" }, audio: false, preferCurrentTab: true };
      const shared = await navigator.mediaDevices.getDisplayMedia(options as DisplayMediaStreamOptions);
      stream.current = shared;
      if (!mounted.current) return;
      const surface = shared.getVideoTracks()[0]?.getSettings().displaySurface;
      if (surface && surface !== "browser") throw new Error("No still was kept. Choose this tab when the browser asks.");
      setCapturing(true);
      const video = document.createElement("video");
      video.muted = true;
      video.srcObject = shared;
      await video.play();
      // Let the note box leave the picture.
      await new Promise(resolve => setTimeout(resolve, 300));
      const crop = stillCrop(screen.getBoundingClientRect(), { width: innerWidth, height: innerHeight }, { width: video.videoWidth, height: video.videoHeight });
      if (!crop) throw new Error("No still was kept. Choose this tab when the browser asks.");
      const scale = Math.min(1, 1600 / crop.width);
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(crop.width * scale));
      canvas.height = Math.max(1, Math.round(crop.height * scale));
      canvas.getContext("2d")!.drawImage(video, crop.x, crop.y, crop.width, crop.height, 0, 0, canvas.width, canvas.height);
      const still = canvas.toDataURL("image/jpeg", 0.85);
      if (mounted.current) setDraft(current => current && { ...current, still });
    } catch (cause) {
      const refused = cause instanceof DOMException;
      if (mounted.current) setFeedback({ text: refused ? "No still was taken. You can send the mark without one." : errorText(cause), failed: !refused });
    } finally {
      stream.current?.getTracks().forEach(track => track.stop());
      stream.current = null;
      busy.current = false;
      if (mounted.current) setCapturing(false);
    }
  }

  async function send(bucket: TryBucket) {
    if (!draft || busy.current) return;
    hush();
    const { shape, from, to, at, still } = draft;
    const spot = shapeSpot(draft);
    const text = draft.text.trim() || defaultMarkText(draft);
    const mark = { shape, from, to, at, session: session.id, versionId: build.versionId, ...draft.spot };
    // An unchanged retry is the same report, even if the stage was resized since, so a send that did land is not filed twice.
    const payload = JSON.stringify([bucket, text, mark, still]);
    if (attempt.current?.payload !== payload) {
      attempt.current = { payload, id: crypto.randomUUID(), tag: tagTryPoint(spot.x * size.w, spot.y * size.h, size.w, size.h) };
    }
    busy.current = true;
    setSending(true);
    setFeedback(null);
    try {
      const result = await sendTryHit({ projectId, build, text, tag: attempt.current.tag, clientReportId: attempt.current.id, bucket, mark, still });
      if (!mounted.current) return;
      endDraft();
      const sent = bucket === "keep" ? "Kept." : bucket === "next" ? "Saved for next." : result.toldBuilder ? "Sent to Bugs and to the team building it." : result.delivered ? "Sent to Bugs." : "Filed for Bugs. Not picked up yet.";
      setFeedback({ text: result.stillMissing ? `${sent} The still may not have attached.` : sent });
    } catch (cause) {
      if (mounted.current) setFeedback({ text: cause instanceof TryHitError ? cause.message : "Couldn't confirm the mark was filed. It is still here, so send it again.", failed: true });
    } finally {
      busy.current = false;
      if (mounted.current) setSending(false);
    }
  }

  async function save(key: string, run: () => Promise<string>) {
    if (saving) return;
    setSaving(key);
    setFeedback(null);
    try {
      const text = await run();
      if (mounted.current) setFeedback({ text });
    } catch (cause) {
      if (mounted.current) setFeedback({ text: errorText(cause), failed: true });
    } finally {
      if (mounted.current) setSaving(null);
    }
  }
  const keep = (ref: string, text: string) => save(ref, async () => {
    await keepTry(projectId, build.versionId, ref);
    if (mounted.current) { setKept(current => [...current, ref]); refresh(); }
    return text;
  });
  const stillOff = (item: TryMark) => save(markKeepRef(item.cardId), async () => {
    const { told } = await reopenTryMark(projectId, item, build, undefined, build.fixes.includes(item.cardId));
    refresh();
    return told ? `Mark ${item.n} is open again and Bugs was told.` : `Mark ${item.n} is open again, but no Bugs agent is running to tell.`;
  });

  function fullScreen() {
    const change = document.fullscreenElement ? document.exitFullscreen() : page.current?.requestFullscreen();
    change?.catch(() => setFeedback({ text: "The browser refused full screen.", failed: true }));
  }

  const live = drag && tool !== "play" ? shapeFromDrag(tool, drag.start, drag.end) : null;
  const drawing = live && tool !== "play" ? { shape: tool, ...live } : draft;
  const composer = draft && size.w > 0 && (() => {
    const width = Math.min(COMPOSER.width, size.w - 16);
    const height = COMPOSER.height + (draft.still ? 70 : 0);
    const spot = shapeSpot(draft);
    const reach = draft.shape === "mark" ? Math.min(64, size.w * 0.065) / size.h : 0;
    const bottom = (Math.max(spot.y, draft.from.y, draft.to.y) + reach) * size.h;
    const top = (Math.min(spot.y, draft.from.y, draft.to.y) - reach) * size.h;
    const below = bottom + COMPOSER.gap + height <= size.h;
    const gap = Math.max(COMPOSER.gap, Math.min(COMPOSER.reach, size.h - 8 - height - bottom));
    const y = below ? bottom + gap : Math.max(8, top - COMPOSER.gap - height);
    const x = Math.max(8, Math.min(spot.x * size.w - width / 2, size.w - width - 8));
    const line: CSSProperties | null = below ? { left: spot.x * size.w, top: bottom, height: gap }
      : y + height < top ? { left: spot.x * size.w, top: y + height, height: top - y - height } : null;
    return { box: { left: x, top: y, width }, line };
  })();

  const hasMarks = (marks?.length ?? 0) > 0 || drafting;
  const asideCollapsed = !hasMarks && !marksError && !marksExpanded;
  const shownTarget = shown ? resolveTryMarkTarget(shown, markBookmarks[shown.cardId]) : null;
  const shownOutcome = shown && shownTarget
    ? describeMarkReturn(shown, shownTarget, {
        here,
        canNavigateFrame: Boolean(frameTarget.href),
        reloadedToTarget: isReloadedTarget(shownTarget),
      })
    : null;
  const statusBadge = !compare && !capturing ? (
    <span className="try-mock-badge" data-tone={drafting || tool !== "play" ? "marking" : shown ? "shown" : undefined}>
      {drafting ? `Marking ${formatPlayed(draft.at)}` : tool !== "play" ? "Draw on the build" : shownOutcome ? shownOutcome.badgeText : "Running"}
    </span>
  ) : null;
  const verdictActions = (
    <div className="try-mock-verdict">
      {keptRefs.includes(buildKeepRef(build.versionId)) ? <b data-status="Kept">You kept this build</b>
        : <button type="button" className="mock-b1" disabled={saving !== null} onClick={() => void keep(buildKeepRef(build.versionId), "Build kept.")}>Keep it</button>}
      {previous && <button type="button" className="mock-b2" aria-pressed={compare} disabled={locked}
        onClick={() => { setTool("play"); clearShown(); setCompare(value => !value); }}>{compare ? "Stop comparing" : "Compare with last"}</button>}
    </div>
  );

  return <div className="try-mock" ref={page} data-testid="shell-v2-try-monitor">
    <StationSubbar ownActions>
      <select className="try-mock-build" aria-label="Build" value={build.versionId} disabled={locked} title={lockTitle}
        onChange={event => { const next = builds.find(item => item.versionId === event.target.value); if (next) switchTo(next); }}>
        {index < 0 && <option value={build.versionId}>{build.label}</option>}
        {builds.map(item => <option key={item.versionId} value={item.versionId}>{item.label}</option>)}
      </select>
      {(options.length > 0 || branchSearch.trim().length > 0) && <button type="button" className="mock-t" aria-expanded={picking} disabled={locked} title={lockTitle}
        onClick={() => { setTool("play"); setPicking(value => !value); }}>More to try</button>}
      <button type="button" className="mock-t" disabled={locked || rebuilding} title={rebuilding ? "Wait for the newer build" : lockTitle} onClick={() => restart()}>Restart</button>
      {confirmReset ? (
        <span className="try-mock-confirm" role="group" aria-label="Confirm reset save">
          <button type="button" className="mock-t try-mock-danger" disabled={resettingSave} onClick={() => void resetSave()}>
            {resettingSave ? "Resetting…" : "Confirm reset"}
          </button>
          <button type="button" className="mock-t" disabled={resettingSave} onClick={() => setConfirmReset(false)}>Cancel</button>
          <span className="try-mock-hint">Saves stay on this device for now.</span>
        </span>
      ) : (
        <button type="button" className="mock-t" disabled={locked || resettingSave} title="Clear saved progress on this device and reload"
          onClick={() => setConfirmReset(true)}>Reset save</button>
      )}
      <button type="button" className="mock-t" onClick={fullScreen}>{isFullscreen ? "Exit full screen" : "Full screen"}</button>
      <button type="button" className="mock-t" aria-pressed={phone} disabled={locked} title={lockTitle} onClick={() => setPhone(value => !value)}>Phone size</button>
      {option?.state === "running" && <button type="button" className="mock-t" disabled={locked || stopping === option.ref}
        onClick={() => void onStop(option)}>{stopping === option.ref ? "Stopping…" : "Stop"}</button>}
      {!frameTarget.relay && <a className="mock-t" href={frameTarget.href ?? build.href} target="_blank" rel="noopener noreferrer">Open in a tab</a>}
      {reportHits && <span className="try-mock-hint">{talks ? "Holds still while you mark" : "Keeps running while you mark"}</span>}
    </StationSubbar>
    <div className="try-mock-main">
      <div className="try-mock-work">
        {reportHits && <div className="try-mock-tools" role="toolbar" aria-label="Marking tools">
          {TOOLS.map(({ id, label, icon }) => <button key={id} ref={id === "play" ? play : undefined} type="button" aria-pressed={tool === id}
            disabled={sending || (id === "play" && drafting)} title={id === "play" ? lockTitle : undefined}
            onClick={() => { setTool(id); if (id !== "play") setCompare(false); }}><ToolIcon>{icon}</ToolIcon>{label}</button>)}
          {speechCtor() && <button type="button" aria-pressed={listening} disabled={sending} onClick={dictate}>
            <ToolIcon><path d="M8 2h4v8H8zM4 9v3h12V9M10 13v5" /></ToolIcon>{listening ? "Stop" : "Dictate"}
          </button>}
        </div>}
        <div className="try-mock-stage">
          {newBuild && <div className="try-mock-banner" role="status">
            <b title={newBuild.label}>New build ready: {fixesText(newBuild.fixes.filter(id => !build.fixes.includes(id)), marks ?? []) ?? newBuild.label}</b>
            {drafting && <span>Finish your mark first</span>}
            <button type="button" className="try-mock-switch" disabled={locked} onClick={() => switchTo(newBuild)}>Switch</button>
            <button type="button" onClick={onLater}>Later</button>
          </div>}
          {offer && <div className="try-mock-banner" role="status">
            <b>{rebuilding ? <>Building… usually about 30 seconds · <ElapsedText since={offer.startedAt} />. Keep playing this one meanwhile</> : `A newer version ${fixesText(nextFixes, marks ?? [])}`}</b>
            {rebuilding ? (
              <button type="button" disabled={stopping === offer.ref} onClick={() => void onStop(offer)}>{stopping === offer.ref ? "Stopping…" : "Stop"}</button>
            ) : <>
              <button type="button" className="try-mock-switch" onClick={() => void onStart(offer)}>Build it</button>
              <button type="button" onClick={() => setPutOff(nextFixes.join())}>Later</button>
            </>}
          </div>}
          {!loads && <div className="try-mock-elsewhere" role="status">
            <p>{frameTarget.relay ? "Couldn't open this build from here. Check your connection and try again." : "This build opens only on the computer that runs VibeSquad. Open VibeSquad there to try it."}</p>
            <button type="button" className="mock-b2" onClick={() => { frameTarget.retry(); refresh(); }}>Try again</button>
          </div>}
          {picking && <TryPicker options={options} currentId={build.versionId} starting={starting} stopping={stopping} error={startError} search={branchSearch} onSearch={onBranchSearch} onStart={item => void onStart(item)} onStop={item => void onStop(item)}
            onOpen={item => { const next = builds.find(other => other.versionId === item.versionId); if (next) switchTo(next); else refresh(); }} />}
          <div className="try-mock-screens" data-compare={compare || undefined}>
            <div className="try-mock-screen" ref={setScreen} data-phone={phone || undefined}>
              {frameTarget.href && <TrySandboxedFrame frameRef={frame} key={`${session.id}:${sent.visit}`} src={placeHref(build, sent.to, frameTarget.href)} title={build.label}
                inert={holding} expiresAt={frameTarget.expiresAt} onRetry={frameTarget.retry} onLoad={() => {
                  setSession(current => current.startedAt ? current : { ...current, startedAt: Date.now() });
                  if (sent.to) tell({ scroll: sent.to.scroll });
                }} />}
              {(tool !== "play" || drafting) && <button ref={picker} type="button" className="try-mock-picker" disabled={sending}
                aria-label={`${TOOLS.find(item => item.id === tool)?.label ?? "Mark"}: draw on the build, or press Enter to mark the middle`}
                onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); const start = pointAt(event); setDrag({ start, end: start }); }}
                onPointerMove={event => { if (drag) setDrag({ start: drag.start, end: pointAt(event) }); }}
                onPointerUp={event => { if (drag && tool !== "play") place(tool, drag.start, pointAt(event)); setDrag(null); }}
                onPointerCancel={() => setDrag(null)}
                onClick={event => { if (event.detail === 0 && tool !== "play") place(tool, { x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 }); }}
                onKeyDown={event => { if (event.key === "Escape" && !drafting) { event.preventDefault(); event.stopPropagation(); setTool("play"); play.current?.focus(); } }} />}
              {!compare && sessionMarks.filter(item => item !== shown && item.mark && onThisPage(item.mark)).map(item => <StageMark key={item.cardId} shift={shiftOf(item.mark!)} n={item.n} label={item.text} mark={item.mark!} size={size} bucket={item.bucket} />)}
              {shown?.mark && !drafting && onThisPage(shown.mark) && <StageMark shift={shiftOf(shown.mark)} n={shown.n} label={shown.text} mark={shown.mark} size={size} bucket={shown.bucket} ghost />}
              {drawing && <StageMark n={nextNumber} mark={drawing} size={size} bucket="draft" />}
              {composer && draft && <>
                {composer.line && <span className="try-mock-line" style={composer.line} />}
                <div className="try-mock-composer" style={composer.box} role="group" aria-label={`Mark ${nextNumber}`} data-hidden={capturing || undefined}>
                  <div>
                    <span className="mock-chip">{nextNumber}</span>
                    <textarea ref={note} rows={2} maxLength={4000} aria-label="Your note for this mark" placeholder="What do you see?" value={draft.text} disabled={sending}
                      onChange={event => setDraft({ ...draft, text: event.target.value })} />
                  </div>
                  {draft.still && <div className="try-mock-still">
                    <img src={draft.still} alt="The still that will be sent with this mark" />
                    <button type="button" className="mock-t" disabled={sending} onClick={() => setDraft({ ...draft, still: null })}>Remove still</button>
                  </div>}
                  <div>
                    <button type="button" className="mock-b2" title="Leave it like this" disabled={sending || capturing} onClick={() => void send("keep")}>Keep</button>
                    <button type="button" className="mock-b1" title="Send it to Bugs now" disabled={sending || capturing} onClick={() => void send("change")}>{sending ? "Sending…" : "Change"}</button>
                    <button type="button" className="mock-b2" title="Not now. Save it for a later build" disabled={sending || capturing} onClick={() => void send("next")}>Next</button>
                  </div>
                  <div>
                    {!draft.still && typeof navigator.mediaDevices?.getDisplayMedia === "function" && <button type="button" className="mock-t"
                      title="Your browser will ask you to share this tab" disabled={sending || capturing} onClick={() => void takeStill()}>Take a still</button>}
                    <button type="button" className="mock-t" disabled={sending || capturing} onClick={() => { setFeedback(null); endDraft(); }}>Discard</button>
                  </div>
                </div>
              </>}
              {compare && previous && <span className="try-mock-side">This build</span>}
            </div>
            {compare && previous && <div className="try-mock-screen" data-last="" data-phone={phone || undefined}>
              {previousTarget.href && <TrySandboxedFrame frameRef={compareFrame} src={previousTarget.href} title={`Last build: ${previous.label}`} expiresAt={previousTarget.expiresAt} onRetry={previousTarget.retry} />}
              <span className="try-mock-side">Last build</span>
            </div>}
          </div>
        </div>
      </div>
      {feedback && <p className="try-mock-feedback" role={feedback.failed ? "alert" : "status"}>{feedback.text}</p>}
      <SessionStrip
        session={session}
        marks={sessionMarks}
        draft={draft && { n: nextNumber, at: draft.at }}
        badge={statusBadge}
        trailing={asideCollapsed ? verdictActions : undefined}
        unresolvedIds={unresolvedIds}
        returnBar={(
          <TrySessionReturnBar
            items={unresolvedItems}
            shownCardId={shownCard}
            here={here}
            canNavigateFrame={Boolean(frameTarget.href)}
            reloadedToTarget={isReloadedTarget(shownTarget)}
            locked={locked}
            lockTitle={lockTitle}
            onJump={item => showMark(item.mark, { focusAside: true })}
            onOpenSavedPath={item => openSavedPath(item.mark)}
            onClearShown={clearShown}
            onBarFocusChange={focused => { returnBarHadFocus.current = focused; }}
          />
        )}
        onShow={cardId => { const item = marks?.find(other => other.cardId === cardId); if (item && !locked) showMark(item, { focusAside: true }); }}
      />
    </div>
    <aside className="try-mock-aside" data-collapsed={asideCollapsed || undefined} aria-label="Marks and build">
      {asideCollapsed ? (
        <button type="button" className="try-mock-aside-toggle" aria-expanded={false} title="Show marks panel"
          onClick={() => setMarksExpanded(true)}>Marks</button>
      ) : <>
        <div className="try-mock-marks">
          <div className="try-mock-head">
            <h3 className="mock-px">Marks</h3>
            <div className="mock-rule" aria-hidden="true" />
            {!hasMarks && !marksError && (
              <button type="button" className="mock-t try-mock-aside-hide" aria-expanded={true} title="Fold marks panel"
                onClick={() => setMarksExpanded(false)}>Hide</button>
            )}
          </div>
        {marksError && <p className="try-mock-quiet" role="alert">Could not load marks. {marks ? "Showing the last ones." : "Trying again shortly."}</p>}
        {!marks && !marksError && <p className="try-mock-quiet" role="status">Loading marks…</p>}
        {marks?.length === 0 && !drafting && <p className="try-mock-quiet">No marks yet. Pick a tool and draw on the build.</p>}
        {(marks?.length ?? 0) > MARKS_SHOWN && <button type="button" className="mock-t" onClick={() => setShowAll(value => !value)}>
          {showAll ? "Show recent marks" : `Show all ${marks!.length} marks`}
        </button>}
        {listed.map(item => {
          const ref = markKeepRef(item.cardId);
          const keptHere = keptRefs.includes(ref);
          const fixed = build.fixes.includes(item.cardId);
          const retry = (fixed || item.status === "Closed" && item.versionId !== build.versionId) && !keptHere;
          const word = fixed ? "Fixed" : "Closed";
          const showing = shownCard === item.cardId;
          const itemTarget = resolveTryMarkTarget(item, markBookmarks[item.cardId]);
          const isUnresolvedHere = unresolvedIds.has(item.cardId);
          const sessionScope = markSessionScope(item, session.id);
          const itemUnresolvedStatus = isUnresolvedStatus(item.status);
          const from = item.versionId && item.versionId !== build.versionId ? builds.find(other => other.versionId === item.versionId)?.label : null;
          return <article key={item.cardId} aria-label={`Mark ${item.n}`} data-unresolved-session={isUnresolvedHere || undefined} data-session-scope={sessionScope}>
            {item.mark ? (
              <button type="button" className="try-mock-thumb" data-bucket={item.bucket ?? undefined} aria-pressed={showing} disabled={locked}
                aria-label={`Show where mark ${item.n} is`} onClick={() => showing ? clearShown() : showMark(item)}>
                <svg aria-hidden="true" width="84" height="66"><MarkDrawing mark={item.mark} size={{ w: 84, h: 66 }} ring={9} /></svg>
                <span className="mock-chip">{item.n}</span>
              </button>
            ) : (
              <button type="button" className="try-mock-thumb try-mock-thumb-nospot" data-bucket={item.bucket ?? undefined} aria-pressed={showing} disabled={locked}
                aria-label={`Mark ${item.n} has no spot`} onClick={() => showing ? clearShown() : showMark(item)}>
                <span className="mock-chip">{item.n}</span>
                <span>No spot</span>
              </button>
            )}
            <div>
              <p>“{item.text}” {!item.mark && <span>· No spot</span>}{item.mark?.at !== null && item.mark?.at !== undefined && <span> {formatPlayed(item.mark.at)}</span>}{from && <span> on {from}</span>}</p>
              <b data-status={keptHere ? "Kept" : fixed ? "Closed" : item.status}>{keptHere ? "Kept in this build" : retry ? showing ? `${word}. Feel right?` : `${word}, try it again`
                : newBuild?.fixes.includes(item.cardId) ? "Fixed in the new build" : nextFixes.includes(item.cardId) ? "Fixed, not built yet" : item.status}</b>
              <TryMarkFrameMeta
                target={itemTarget}
                sessionScope={sessionScope}
                isUnresolvedStatus={itemUnresolvedStatus}
                unresolvedInSession={isUnresolvedHere}
                showing={showing}
                showAction={!retry}
                canReportHere={talks}
                canNavigateFrame={Boolean(frameTarget.href)}
                reloadedToTarget={isReloadedTarget(itemTarget)}
                locked={locked}
                lockTitle={lockTitle}
                onJump={() => showMark(item)}
                onOpenSavedPath={() => openSavedPath(item)}
              />
              {retry && <div className="try-mock-actions">
                {showing ? <>
                  <button type="button" className="mock-b1" disabled={saving !== null} onClick={() => void keep(ref, `Mark ${item.n} kept.`)}>Keep it</button>
                  <button type="button" className="mock-t" disabled={saving !== null} onClick={() => void stillOff(item)}>Still off</button>
                </> : <button type="button" className="mock-b1" disabled={locked} onClick={() => showMark(item)}>{itemTarget.kind === "bookmark" && talks ? "Open bookmark" : !item.mark ? "Review note" : item.mark.place && talks ? "Go back to it" : "Show the spot"}</button>}
              </div>}
            </div>
          </article>;
        })}
        {draft && <article aria-label={`Mark ${nextNumber}, not sent`}>
          <span className="try-mock-thumb" data-bucket="draft">
            <svg aria-hidden="true" width="84" height="66"><MarkDrawing mark={draft} size={{ w: 84, h: 66 }} ring={9} /></svg>
            <span className="mock-chip">{nextNumber}</span>
          </span>
          <div><p>{draft.text && `“${draft.text}” `}<span>{formatPlayed(draft.at)}</span></p><b data-status="draft">Writing it now</b></div>
        </article>}
      </div>
      {error && <p className="try-mock-quiet" role="alert">Could not check for new builds. <button type="button" className="mock-t" onClick={refresh}>Retry</button></p>}
      {startError && !picking && <p className="try-mock-quiet" role="alert">{startError}</p>}
      {option?.state === "failed" && <p className="try-mock-quiet" role="alert">The newer build failed. {option.error} <button type="button" className="mock-t" onClick={() => void onStart(option)}>Try again</button></p>}
      {!offer && !newBuild && (option?.behind ?? 0) > 0 && <p className="try-mock-quiet">There is newer work than this build. <button type="button" className="mock-t"
        disabled={locked || starting !== null} onClick={() => void onStart(option!)}>Build the newest</button></p>}
      {landed.length > 0 && <details className="try-mock-landed">
        <summary>{landed.length} {landed.length === 1 ? "change" : "changes"} since the last build ▾</summary>
        <ul>{landed.map((text, i) => <li key={i}>{text}</li>)}</ul>
      </details>}
      {verdictActions}
      </>}
    </aside>
  </div>;
}
