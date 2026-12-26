// Final-mock Wireframe: one mock drawn as Mock -> Riff -> Make -> Implement. The page owns the step; MockStation owns the data.
import { useEffect, useMemo, useRef, useState } from "react";
import { getDraft } from "./drafts";
import { CapturedScreenGrid, MockStage, useRiffChip, type MockArtifactPaneProps } from "./MockArtifactPane";
import MockFrame from "./MockFrame";
import { getMock } from "./mockApi";
import { formatCapturedAt, isOutsideVersion, looksLikeFullPage, previousVersion, resolveSelected, type MockVersion, type UiPackScreen } from "./mockArtifactView";
import { looksLikeHtml } from "./mockStationLogic";
import { setOneChatChip } from "./oneChatPrefill";
import { openOneChat } from "./openOneChat";
import { focusOneChat, prefillOverlordChat } from "./prefillOverlordChat";
import type { LoopStep } from "./stations/wireframeRoute";
import { APP_PROJECT, captureLiveScreen, liveScreens, type LiveScreen } from "./wireframeLiveCapture";
import { BUILD_REQUEST_SENT_EVENT, buildRequestText, captureAfterBuildRequest, loadBuildRequests, loadBuildReviews, loadChosenVersions, loadLiveCaptures, saveBuildReview, saveChosenVersion, shortNote, stagePendingBuildRequest, undoRequestText } from "./wireframeStationLogic";

export type WireframeLoopPaneProps = MockArtifactPaneProps & {
  project: string;
  screenId?: string;
  screenName?: string;
  step: LoopStep;
  onStep: (step: LoopStep) => void;
  onOpenBoxes: () => void;
  onCompare: () => void;
  /** What a slow request is doing, in plain words. */
  working?: string | null;
  onStop?: () => void;
  /** Send the instruction that just failed again. */
  onRetry?: () => void;
  /** Open the mock this screen already has. */
  onContinue?: (screenId: string) => void;
  linkedArtifactFor?: (screenId: string) => string | undefined;
  /** Goes up when a new picture was taken, so the page rereads them. */
  captureVersion?: number;
};

type StartKind = "screen" | "html" | "words";
const STARTS: readonly { id: StartKind; label: string; hint: string }[] = [
  { id: "screen", label: "A real screen", hint: "The app as it looks now" },
  { id: "html", label: "HTML", hint: "Paste a page you already have" },
  { id: "words", label: "A description", hint: "Say what the screen should do" },
];

// Versions never change once saved, so their HTML is kept (a small, bounded number of them) while thumbnails scroll in and out.
const HTML_CACHE_MAX = 40;
const htmlCache = new Map<string, Promise<string>>();
function versionHtml(project: string, artifactId: string, version: number): Promise<string> {
  const key = `${project}\0${artifactId}\0${version}`;
  const hit = htmlCache.get(key);
  if (hit) return hit;
  const made = getMock(project, artifactId, version).then((m) => {
    if (typeof m.html !== "string") throw new Error("No page in this version");
    return m.html;
  });
  htmlCache.set(key, made);
  made.catch(() => { if (htmlCache.get(key) === made) htmlCache.delete(key); });
  if (htmlCache.size > HTML_CACHE_MAX) htmlCache.delete(htmlCache.keys().next().value!);
  return made;
}

/** A still, script-less picture of one version. Fetches its page only once it scrolls into view. */
function VersionPicture({ project, artifactId, version }: { project: string; artifactId: string; version: MockVersion }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [seen, setSeen] = useState(false);
  const [fetched, setFetched] = useState<{ html?: string; failed?: boolean }>({});
  const html = version.html ?? fetched.html;

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(el);
    if (typeof IntersectionObserver === "undefined") { setSeen(true); return () => ro?.disconnect(); }
    const io = new IntersectionObserver((rows) => { if (rows.some((r) => r.isIntersecting)) { setSeen(true); io.disconnect(); } });
    io.observe(el);
    return () => { ro?.disconnect(); io.disconnect(); };
  }, []);

  const need = seen && version.html === undefined;
  useEffect(() => {
    if (!need) return;
    let live = true;
    setFetched({});
    versionHtml(project, artifactId, version.version).then(
      (h) => { if (live) setFetched({ html: h }); },
      () => { if (live) setFetched({ failed: true }); },
    );
    return () => { live = false; };
  }, [need, project, artifactId, version.version]);

  const frameWidth = looksLikeFullPage(html, version.createdBy) ? 1440 : 864;
  return (
    <div className="wfl-pic" ref={box} inert aria-hidden="true">
      {seen && html !== undefined && width > 0 ? (
        <div className="wfl-pic-page" style={{ width: frameWidth, height: frameWidth * 0.625, transform: `scale(${width / frameWidth})` }}>
          <MockFrame html={html} title={`Version ${version.version}`} className="mock-artifact-frame mock-artifact-frame-fixed" />
        </div>
      ) : (
        <span className="wfl-pic-note">{fetched.failed ? "Preview did not load" : "Loading"}</span>
      )}
    </div>
  );
}

function captionOf(v: MockVersion): string {
  if (v.note) return shortNote(v.note);
  if (v.createdBy === "snapshot") return "The real screen, as captured";
  if (isOutsideVersion(v)) return v.title ? `${v.title}${v.createdAt ? `, ${formatCapturedAt(v.createdAt)}` : ""}` : "Pasted from outside";
  if (v.version === 1) return "Drawn from your description";
  return v.createdAt ? `Made ${formatCapturedAt(v.createdAt)}` : "";
}

function screenPicture(screens: readonly UiPackScreen[], screenId?: string): UiPackScreen | undefined {
  if (!screenId) return undefined;
  const mine = screens.filter((s) => s.screenId === screenId);
  const theme = typeof document !== "undefined" && document.documentElement.dataset.theme === "light" ? "light" : "dark";
  return mine.find((s) => s.theme === theme) ?? mine[0];
}

export default function WireframeLoopPane(props: WireframeLoopPaneProps) {
  const {
    project, screenId, screenName, step, onStep, onOpenBoxes, onCompare, working, onStop, onRetry, onContinue, linkedArtifactFor, captureVersion = 0,
    versions, selectedVersion, busy = false, error, missingLink = false, onClearMissingLink, active = true,
    screens = [], screensLoading = false, screensError = null, currentArtifactId = null, mockHistory = [], onSelectHistoryMock,
    pendingCapture = null, onStartFreshCapture, onDismissPendingCapture, onPickScreen, onCreate, onRiff, onPin, onSelect,
    scriptsAllowed = false, onRunScripts, onPauseScripts,
  } = props;
  const current = resolveSelected(versions, selectedVersion);
  const name = screenName ?? current?.title?.trim() ?? "this mock";
  const at: LoopStep = current ? step : "mock";

  const [startPick, setStart] = useState<StartKind | null>(null);
  const [page, setPage] = useState("");
  const [words, setWords] = useState("");
  const [scaleMode, setScaleMode] = useState<"fit" | "actual">("fit");
  const [chosenMap, setChosenMap] = useState(() => loadChosenVersions(project));
  const [requestMap, setRequestMap] = useState(() => loadBuildRequests(project));
  const [reviewMap, setReviewMap] = useState(() => loadBuildReviews(project));
  const [localError, setLocalError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [confirmingUndo, setConfirmingUndo] = useState(false);
  const [taking, setTaking] = useState(false);
  const [drafted, setDrafted] = useState<string | null>(null);
  const [undoDrafted, setUndoDrafted] = useState<string | null>(null);

  const fromChat = useRef(false);
  // Leaving Riff drops our chip, so the next Send in chat is never swallowed as a riff.
  const riff = useRiffChip({
    active: active && at === "riff",
    current,
    currentArtifactId,
    busy,
    chipLabel: current ? `Riffing on ${name}, version ${current.version}` : "",
    onRiff: (text) => { fromChat.current = true; onRiff(text); },
  });
  // A change asked for in chat keeps the chat on this mock: the next message is the next change.
  useEffect(() => {
    if (busy || !fromChat.current || !current || at !== "riff" || !active) return;
    fromChat.current = false;
    riff.keepRiffing();
  }, [busy, current?.version, at, active]);
  useEffect(() => { setLocalError(null); setDrafted(null); setUndoDrafted(null); setConfirmingUndo(false); }, [at, currentArtifactId]);
  useEffect(() => { setReviewMap(loadBuildReviews(project)); setRequestMap(loadBuildRequests(project)); setChosenMap(loadChosenVersions(project)); }, [project]);
  useEffect(() => {
    const onSent = (e: Event) => {
      const detail = (e as CustomEvent<{ project?: string; artifactId?: string; saved?: boolean }>).detail;
      if (detail?.project !== project) return;
      setRequestMap(loadBuildRequests(project));
      if (detail.artifactId && detail.artifactId === currentArtifactId) {
        if (detail.saved === false) {
          setDrafted("Build request sent.");
          setLocalError("The build request was sent, but it could not be remembered in this browser.");
        } else {
          setDrafted("Build request sent.");
          setLocalError(null);
        }
      }
    };
    window.addEventListener(BUILD_REQUEST_SENT_EVENT, onSent);
    return () => window.removeEventListener(BUILD_REQUEST_SENT_EVENT, onSent);
  }, [project, currentArtifactId]);
  // A new step starts at its top, not at the last step's scroll position.
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const panel = active ? root.current?.closest(".wf-viewpanel") : null;
    if (panel) panel.scrollTop = 0;
  }, [at]);

  const captures = useMemo(() => loadLiveCaptures(project), [project, captureVersion]);
  const canCapture = project === APP_PROJECT;
  // "A real screen" is a dead end while a project has no pictures, so begin on words there. Typing words picks that start, so pictures that load late never pull the owner off them.
  const start: StartKind = startPick ?? (canCapture || screens.length > 0 ? "screen" : "words");
  const takePicture = async (screen: LiveScreen, startNew: boolean) => {
    setLocalError(null);
    setTaking(true);
    try { await captureLiveScreen(project, screen, startNew); }
    catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
    finally { setTaking(false); }
  };

  const chosen = currentArtifactId ? versions.find((v) => v.version === chosenMap[currentArtifactId]) ?? null : null;
  useEffect(() => { setUndoDrafted(null); setConfirmingUndo(false); }, [chosen?.version]);
  const newest = [...versions].sort((a, b) => b.version - a.version);

  const choose = (version: number) => {
    if (!currentArtifactId) return;
    if (!saveChosenVersion(project, currentArtifactId, version)) {
      setLocalError("Your pick could not be saved in this browser.");
      return;
    }
    setLocalError(null);
    setChosenMap(loadChosenVersions(project));
  };

  const draftInChat = async (text: string): Promise<string | null> => {
    setAsking(true); setLocalError(null);
    try {
      const target = await openOneChat();
      if (!target) { setLocalError("The chat did not open, so nothing was sent. Open the chat on the right and try again."); return null; }
      setOneChatChip(null); // any armed chip would take this Send for itself
      if (getDraft(`${target}:draft`).includes(text)) focusOneChat(target, { atEnd: true, flash: true });
      else prefillOverlordChat(target, text);
      return target;
    } finally {
      setAsking(false);
    }
  };

  const askToBuild = async () => {
    if (!chosen || !currentArtifactId || asking) return;
    setDrafted(null);
    const text = buildRequestText({ screenName: name, screenId, version: chosen.version, note: chosen.note, file: chosen.file, artifactId: currentArtifactId });
    const target = await draftInChat(text);
    if (!target) return;
    stagePendingBuildRequest({
      project,
      artifactId: currentArtifactId,
      version: chosen.version,
      targetId: target,
      match: text.split("\n")[0] ?? text,
    });
    setDrafted("The build request is in the chat box. Read it, then press Send.");
  };

  const acceptBuilt = (builtArtifactId: string) => {
    if (!chosen || !currentArtifactId) return;
    if (!saveBuildReview(project, currentArtifactId, { status: "accepted", version: chosen.version, at: new Date().toISOString(), builtArtifactId })) {
      setLocalError("Your choice could not be saved in this browser.");
      return;
    }
    setLocalError(null);
    setUndoDrafted(null);
    setConfirmingUndo(false);
    setReviewMap(loadBuildReviews(project));
  };

  const askToUndo = async (builtArtifactId: string) => {
    if (!chosen || !currentArtifactId || asking) return;
    setUndoDrafted(null);
    const text = undoRequestText({ screenName: name, screenId, version: chosen.version, note: chosen.note, file: chosen.file, artifactId: currentArtifactId });
    if (!(await draftInChat(text))) return;
    if (!saveBuildReview(project, currentArtifactId, { status: "undo-requested", version: chosen.version, at: new Date().toISOString(), builtArtifactId })) {
      setConfirmingUndo(false);
      setUndoDrafted("Undo was written in the chat box. Read it and press Send — the screen is not undone yet.");
      setLocalError("The undo request was written in the chat box, but it could not be remembered in this browser.");
      return;
    }
    setConfirmingUndo(false);
    setReviewMap(loadBuildReviews(project));
    setUndoDrafted("Undo was asked for in the chat box. Read it and press Send — the screen is not undone yet.");
  };

  const problem = localError ?? error;
  const errorLine = problem ? <div className="wfl-error" role="alert" data-testid="mock-error"><span>{problem}</span>{onRetry && error ? <button type="button" className="mock-b2" data-testid="wfl-retry" onClick={onRetry}>Try again</button> : null}</div> : null;
  const stopButton = onStop ? <button type="button" className="mock-b2" data-testid="wfl-stop" onClick={onStop}>Stop</button> : null;

  if (at === "mock") {
    const startWith = (text: string) => { setLocalError(null); onCreate(text); };
    return (
      <div ref={root} className="wfl wfl-start" data-testid="wfl-mock">
        <section className="wfl-from" aria-label="Start from">
          <h3 className="wfl-head"><span className="mock-px">Start from</span><span className="mock-rule" aria-hidden="true" /></h3>
          <div className="wfl-from-list">
            {STARTS.map((s) => (
              <button key={s.id} type="button" className="wfl-from-row" aria-pressed={start === s.id} data-testid={`wfl-start-${s.id}`} onClick={() => { setStart(s.id); setLocalError(null); }}>
                <b>{s.label}</b><span>{s.hint}</span>
              </button>
            ))}
            <button type="button" className="wfl-from-row" data-testid="wfl-start-boxes" onClick={onOpenBoxes}>
              <b>Blank boxes</b><span>Draw the layout yourself in Boxes</span>
            </button>
          </div>
          {current ? (
            <p className="wfl-quiet">
              {`${name} is open at version ${current.version}. `}
              <button type="button" className="wfl-link" onClick={() => onStep("riff")}>Back to it</button>
            </p>
          ) : null}
        </section>
        <section className="wfl-start-panel" aria-label={STARTS.find((s) => s.id === start)!.label}>
          {missingLink ? (
            <div className="wfl-banner" role="status" data-testid="mock-missing-link">
              <span>The mock for this screen is missing or was removed. Pick a new start below.</span>
              {onClearMissingLink ? <button type="button" className="mock-b2" data-testid="mock-clear-missing" onClick={onClearMissingLink}>Start fresh</button> : null}
            </div>
          ) : null}
          {busy ? <div className="wfl-row"><span className="wfl-quiet" role="status">{working ?? "Loading"}</span>{stopButton}</div> : null}
          {errorLine}
          {start === "screen" ? (
            <>
              {canCapture ? (
                <>
                  <p className="wfl-quiet">Pick a page. VibeSquad opens it, takes a picture of it as it looks now, and comes back here.</p>
                  <ul className="wfl-live" data-testid="wfl-live" aria-label="Pages of this app">
                    {liveScreens().map((s) => {
                      const has = linkedArtifactFor?.(s.id);
                      return (
                        <li key={s.id}>
                          <span className="wfl-cap"><b>{s.name}</b><span>{has ? "You have a mock of this" : captures[s.id] ? `Last picture ${formatCapturedAt(captures[s.id].at)}` : "No picture yet"}</span></span>
                          {has && onContinue ? <button type="button" className="mock-b1" data-testid={`wfl-continue-${s.id}`} disabled={busy || taking} onClick={() => onContinue(s.id)}>Keep going</button> : null}
                          <button type="button" className="mock-b2" data-testid={`wfl-live-${s.id}`} aria-label={`Start a new mock from ${s.name} as it looks now`} disabled={busy || taking} onClick={() => void takePicture(s, true)}>{has ? "Start over" : "Start"}</button>
                        </li>
                      );
                    })}
                  </ul>
                </>
              ) : !screens.length && !screensLoading && !screensError ? (
                <p className="wfl-quiet" data-testid="wfl-no-live">There are no pictures of this project&apos;s screens yet. Paste its HTML or describe the screen instead.</p>
              ) : null}
              {screens.length || (!canCapture && (screensLoading || screensError)) ? (
                <>
                  {canCapture ? <h3 className="wfl-head"><span className="mock-px">Saved pictures</span><span className="mock-rule" aria-hidden="true" /></h3> : null}
                  <CapturedScreenGrid screens={screens} screensLoading={screensLoading} screensError={screensError} busy={busy} onPickScreen={onPickScreen} />
                </>
              ) : null}
            </>
          ) : start === "html" ? (
            <>
              <textarea className="wfl-text" data-testid="wfl-html" aria-label="Paste HTML" placeholder="Paste the whole page here" value={page} onChange={(e) => setPage(e.target.value)} />
              <div className="wfl-row">
                <span className="wfl-quiet">Scripts in a pasted page stay off until you turn them on.</span>
                <button
                  type="button" className="mock-b1" data-testid="wfl-html-start" disabled={busy || !page.trim()}
                  onClick={() => (looksLikeHtml(page) ? startWith(page) : setLocalError("That does not look like HTML. Use A description for plain words."))}
                >Start</button>
              </div>
            </>
          ) : (
            <>
              <textarea className="wfl-text" data-testid="wfl-words" aria-label="Describe the screen" placeholder="What should this screen show, and what should you be able to do on it?" value={words} onChange={(e) => { setStart("words"); setWords(e.target.value); }} />
              <div className="wfl-row">
                <span className="wfl-quiet">An agent draws the first version.</span>
                <button type="button" className="mock-b1" data-testid="wfl-words-start" disabled={busy || !words.trim()} onClick={() => startWith(words)}>Start</button>
              </div>
            </>
          )}
        </section>
      </div>
    );
  }

  if (!current || !currentArtifactId) return null;

  if (at === "make") {
    return (
      <div ref={root} className="wfl wfl-make" data-testid="wfl-make">
        <div className="wfl-row">
          <span className="wfl-line">{chosen ? `Version ${chosen.version} is your pick.` : versions.length > 1 ? "Look at them side by side and pick one." : "There is one version so far. Pick it, or go back and riff."}</span>
          <button type="button" className="mock-b2" onClick={() => onStep("riff")}>Back to riffing</button>
          <button type="button" className="mock-b1" data-testid="wfl-to-implement" disabled={!chosen} onClick={() => onStep("implement")}>Build this one</button>
        </div>
        {errorLine}
        <ul className="wfl-pair" aria-label="Versions">
          {newest.map((v) => {
            const picked = chosen?.version === v.version;
            return (
              <li key={v.version} className="wfl-card" data-picked={picked || undefined}>
                <VersionPicture project={project} artifactId={currentArtifactId} version={v} />
                <div className="wfl-row">
                  <span className="wfl-cap"><b>{`Version ${v.version}`}</b><span>{captionOf(v)}</span></span>
                  <button type="button" className={picked ? "mock-b2" : "mock-b1"} aria-pressed={picked} aria-label={picked ? `Version ${v.version}, your pick` : `Pick version ${v.version}`} data-testid={`wfl-pick-${v.version}`} onClick={() => choose(v.version)}>
                    {picked ? "Your pick" : "Pick this one"}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  if (at === "implement") {
    const live = screenId ? captures[screenId] : undefined;
    const today = live ? undefined : screenPicture(screens, screenId);
    const page = canCapture ? liveScreens().find((s) => s.id === screenId) : undefined;
    if (!chosen) {
      return (
        <div ref={root} className="wfl wfl-make" data-testid="wfl-implement">
          <div className="wfl-row">
            <span className="wfl-line">Pick a version first, then it can be built.</span>
            <button type="button" className="mock-b1" onClick={() => onStep("make")}>Pick one</button>
          </div>
        </div>
      );
    }
    const buildRequest = requestMap[currentArtifactId];
    const askedForChosen = Boolean(buildRequest && buildRequest.version === chosen.version);
    const hasReview = captureAfterBuildRequest(live, buildRequest, currentArtifactId, chosen.version);
    const savedReview = reviewMap[currentArtifactId];
    const review = hasReview && live && savedReview && savedReview.version === chosen.version && savedReview.builtArtifactId === live.artifactId
      ? savedReview
      : null;
    const reviewText = undoDrafted
      ? undoDrafted
      : review?.status === "accepted"
        ? `Accepted version ${chosen.version}, ${formatCapturedAt(review.at)}.`
        : review?.status === "undo-requested"
          ? `Undo was asked for (version ${chosen.version}, ${formatCapturedAt(review.at)}). It is not done yet.`
          : "Does this match what you wanted?";
    const isAccepted = review?.status === "accepted";
    const reviewChipClass = isAccepted ? "wfl-review-chip is-accepted" : "wfl-review-chip is-undo";
    const acceptButtonClass = isAccepted ? "mock-b2" : "mock-b1";
    const missingReviewText = !askedForChosen
      ? `Ask to build version ${chosen.version} first.`
      : page
        ? "Take a new picture after the build."
        : `No picture taken after you asked to build version ${chosen.version}.`;
    return (
      <div ref={root} className="wfl wfl-make" data-testid="wfl-implement">
        <ul className="wfl-pair" aria-label={hasReview ? "Screen now and your pick" : "Before and after"}>
          <li className="wfl-card" data-testid={hasReview ? "wfl-built-card" : undefined} data-review={review?.status || undefined}>
            {live ? <VersionPicture project={project} artifactId={live.artifactId} version={{ version: 1, createdBy: "snapshot" }} /> : today ? <img className="wfl-pic wfl-shot" src={today.pngUrl} alt={`${name} as it looks today`} /> : <div className="wfl-pic"><span className="wfl-pic-note">No picture of this screen has been captured.</span></div>}
            <div className="wfl-row">
              <span className="wfl-cap">
                <b>{hasReview ? "Screen now" : "Today"}</b>
                <span>
                  {hasReview && live
                    ? `Picture taken ${formatCapturedAt(live.at)}, after you asked to build version ${chosen.version}`
                    : live
                      ? `Picture taken ${formatCapturedAt(live.at)}`
                      : today
                        ? `Captured ${formatCapturedAt(today.capturedAt)}`
                        : ""}
                </span>
              </span>
              {page ? <button type="button" className="mock-b2" data-testid="wfl-recapture" disabled={taking} onClick={() => void takePicture(page, false)}>Take a new picture</button> : null}
            </div>
          </li>
          <li className="wfl-card" data-picked="true">
            <VersionPicture project={project} artifactId={currentArtifactId} version={chosen} />
            <span className="wfl-cap"><b>{`Your pick, version ${chosen.version}`}</b><span>{captionOf(chosen)}</span></span>
          </li>
        </ul>
        {hasReview && live ? (
          <section className="wfl-review" aria-label="Review screen now" data-testid="wfl-review" data-review={review?.status || undefined}>
            {confirmingUndo ? (
              <div className="wfl-review-confirm" role="group" aria-label="Confirm undo" data-testid="wfl-undo-confirm">
                <span className="wfl-line">{`Ask an agent to put ${name} back as it was before version ${chosen.version}? Nothing changes until the agent does it.`}</span>
                <div className="wfl-review-actions">
                  <button type="button" className="mock-b2" data-testid="wfl-undo-cancel" disabled={asking} onClick={() => setConfirmingUndo(false)}>Cancel</button>
                  <button type="button" className="mock-b1" data-testid="wfl-undo-send" disabled={asking} onClick={() => void askToUndo(live.artifactId)}>Ask to undo</button>
                </div>
              </div>
            ) : (
              <div className="wfl-row">
                <span className="wfl-review-status" role="status" data-testid="wfl-review-status">
                  {review ? (
                    <span className={reviewChipClass} data-testid="wfl-review-chip">
                      {isAccepted ? "Accepted" : "Undo requested"}
                    </span>
                  ) : null}
                  <span>{reviewText}</span>
                </span>
                <button type="button" className="mock-b2" data-testid="wfl-undo" disabled={asking} onClick={() => { setLocalError(null); setConfirmingUndo(true); }}>Undo</button>
                <button
                  type="button"
                  className={acceptButtonClass}
                  data-testid="wfl-accept"
                  aria-pressed={isAccepted}
                  disabled={asking || isAccepted}
                  onClick={() => acceptBuilt(live.artifactId)}
                >
                  {isAccepted ? "Accepted" : "Accept"}
                </button>
              </div>
            )}
          </section>
        ) : (
          <p className="wfl-quiet wfl-review-empty" data-testid="wfl-review-empty">{missingReviewText}</p>
        )}
        <div className="wfl-row">
          <span className="wfl-line" role="status" data-testid="wfl-build-status">{drafted ?? "This writes the build request in chat. Nothing is sent until you press Send."}</span>
          <button type="button" className="mock-b2" data-testid="wfl-compare" onClick={onCompare}>Compare layouts</button>
          <button type="button" className="mock-b1" data-testid="wfl-build" disabled={asking} onClick={() => void askToBuild()}>Ask to build it</button>
        </div>
        {errorLine}
      </div>
    );
  }

  const prev = previousVersion(versions, current.version);
  const fullPage = looksLikeFullPage(current.html, current.createdBy);
  return (
    <div ref={root} className="wfl wfl-riff" data-testid="wfl-riff">
      <section className="wfl-main" aria-label={`${name}, version ${current.version}`}>
        {pendingCapture ? (
          <div className="wfl-banner" role="status" data-testid="mock-existing-capture-banner">
            <span>{`This is the mock you already have for ${pendingCapture.name}.`}</span>
            {onStartFreshCapture ? <button type="button" className="mock-b2" data-testid="mock-start-fresh-capture" disabled={busy} onClick={() => onStartFreshCapture(pendingCapture.screenEntryId)}>Start fresh from the screen</button> : null}
            {onDismissPendingCapture ? <button type="button" className="mock-b2" data-testid="mock-dismiss-capture" onClick={onDismissPendingCapture}>Keep this one</button> : null}
          </div>
        ) : null}
        <MockStage current={current} active={active} scaleMode={scaleMode} scriptsAllowed={scriptsAllowed} />
        <div className="wfl-row">
          <span className="wfl-line" role="status">
            {`Version ${current.version}. `}
            {working ?? (busy ? "Loading" : (
              <button type="button" className="wfl-link" data-testid="mock-riff-arm" disabled={busy} onClick={() => { if (riff.folded) riff.armRiff(); else void riff.handleOpenChat(); }}>
                Say the next change in chat.
              </button>
            ))}
          </span>
          {stopButton}
          <button type="button" className="mock-b2" data-testid="wfl-draw" disabled={busy} onClick={onOpenBoxes}>Draw a change</button>
          <button type="button" className="mock-b2" data-testid="mock-undo" disabled={busy || prev === null} onClick={() => prev !== null && onSelect(prev)}>Undo</button>
          <button type="button" className="mock-b1" data-testid="wfl-to-make" disabled={busy} onClick={() => onStep("make")}>Pick one</button>
        </div>
        {riff.chatHint ? <div className="wfl-quiet" role="status" data-testid="mock-chat-hint">{riff.chatHint}</div> : null}
        {errorLine}
        <div className="wfl-tools" role="group" aria-label="Preview options">
          <span className="wfl-quiet">{`${isOutsideVersion(current) && !current.title ? "From outside. " : ""}${scriptsAllowed ? "Scripts are on." : "Scripts are off."}`}</span>
          {scriptsAllowed
            ? onPauseScripts ? <button type="button" className="mock-t" data-testid="mock-pause-scripts" onClick={() => onPauseScripts(current.version)}>Turn off</button> : null
            : onRunScripts ? <button type="button" className="mock-t" data-testid="mock-run-scripts" onClick={() => onRunScripts(current.version)}>Run scripts</button> : null}
          {fullPage ? <button type="button" className="mock-t" data-testid="mock-scale-toggle" aria-pressed={scaleMode === "actual"} onClick={() => setScaleMode((m) => (m === "fit" ? "actual" : "fit"))}>Actual size</button> : null}
          <button type="button" className="mock-t" data-testid="mock-pin" disabled={busy} onClick={() => onPin(current.version)}>Save as layout</button>
          {mockHistory.length > 1 && onSelectHistoryMock ? (
            <select className="wfl-select" data-testid="mock-history-picker" aria-label="Earlier mocks of this screen" disabled={busy} value={currentArtifactId} onChange={(e) => onSelectHistoryMock(e.target.value)}>
              {mockHistory.map((id, i) => <option key={id} value={id}>{i === 0 ? "Latest mock" : `Earlier mock ${i}`}</option>)}
            </select>
          ) : null}
        </div>
      </section>
      <aside className="wfl-rail" aria-label="Versions">
        <h3 className="wfl-head"><span className="mock-px">Versions</span><span className="mock-rule" aria-hidden="true" /></h3>
        <ul className="wfl-versions" data-testid="wfl-versions">
          {newest.map((v) => {
            const on = v.version === current.version;
            return (
              <li key={v.version} className="wfl-version" data-on={on || undefined}>
                <VersionPicture project={project} artifactId={currentArtifactId} version={v} />
                <button type="button" className="wfl-cap" aria-current={on ? "true" : undefined} disabled={busy && !on} data-testid={`wfl-version-${v.version}`} onClick={() => { if (!on) onSelect(v.version); }}>
                  <b>{`Version ${v.version}${chosen?.version === v.version ? ", your pick" : ""}`}</b><span>{captionOf(v)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </aside>
    </div>
  );
}
