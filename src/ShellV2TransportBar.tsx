import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { fetchLeaveDigest } from "./leaveDigest";
import { type SchedulerStatus, formatTokens } from "./shellV2Logic";
import { recordedTokensPerMinute, tokenSample, transportMetrics, type TokenSample } from "./shellV2TransportBarLogic";
import { saveKeepBuilding } from "./teams";
import "./shellV2TransportBar.css";

const pendingSettings = new Map<string, Promise<void>>();

function KeepBuilding({ projectId }: { projectId: string }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      await pendingSettings.get(projectId)?.catch(() => {});
      if (controller.signal.aborted) return;
      const digest = await fetchLeaveDigest({ project: projectId, signal: controller.signal });
      if (controller.signal.aborted) return;
      setEnabled(digest.projects.find(project => project.id === projectId)?.keepBuilding ?? null);
    }
    void load().catch(() => {
      if (!controller.signal.aborted) setError("Could not load Keep building.");
    });
    return () => controller.abort();
  }, [projectId, attempt]);

  async function toggle() {
    if (enabled === null || pendingSettings.has(projectId)) return;
    const next = !enabled;
    setBusy(true);
    setError("");
    const save = saveKeepBuilding(projectId, next);
    pendingSettings.set(projectId, save);
    try {
      await save;
      setEnabled(next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not save Keep building.");
    } finally {
      pendingSettings.delete(projectId);
      setBusy(false);
    }
  }

  if (error && enabled === null) return <button type="button" title={error}
    onClick={() => { setError(""); setAttempt(attempt + 1); }}>Retry Keep building</button>;

  return <>
    <button type="button" role="switch" data-testid="shell-v2-keep-building" aria-checked={enabled ?? false}
      disabled={busy || enabled === null} title={enabled === null ? "Overnight setting unavailable" : undefined}
      onClick={() => void toggle()}>
      Keep building while I’m away <span className="shell-v2-transport-switch" aria-hidden="true" />
    </button>
    {error && <span className="shell-v2-transport-error" role="alert">{error}</span>}
  </>;
}

function ShipWave({ projectName }: { projectName: string }) {
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const detail = useId();
  useEffect(() => { if (open) dialog.current?.showModal(); }, [open]);
  return <>
    <button type="button" aria-haspopup="dialog" data-testid="shell-v2-ship-wave"
      onClick={() => setOpen(true)}>Ship wave</button>
    {open && <dialog ref={dialog} className="shell-v2-ship-dialog" aria-labelledby={title} aria-describedby={detail}
      onClose={() => setOpen(false)}>
      <h2 id={title}>Ship wave · {projectName}</h2>
      <p id={detail}>Wave shipping is unavailable for this project.</p>
      <div className="shell-v2-ship-actions">
        <button type="button" onClick={() => dialog.current?.close()}>Cancel</button>
        <button type="button" disabled>Confirm ship</button>
      </div>
    </dialog>}
  </>;
}

export function ShellV2TransportBar({ project, status, error, owner, children }: {
  project: { id: string; name: string } | null;
  status: SchedulerStatus | null;
  error: boolean;
  owner: boolean;
  children?: ReactNode;
}) {
  const projectId = project?.id ?? null;
  const [rate, setRate] = useState<number | null>(null);
  const previous = useRef<TokenSample | null>(null);
  useEffect(() => {
    if (!status || error) {
      previous.current = null;
      setRate(null);
      return;
    }
    const current = tokenSample(status, projectId, performance.now());
    const baseline = previous.current;
    // Keep a full sampling window even when focus or a Hold triggers extra reads.
    if (baseline && current.at - baseline.at < 20_000) return;
    previous.current = current;
    setRate(baseline ? recordedTokensPerMinute(baseline, current) : null);
  }, [status, error, projectId]);

  const metrics = transportMetrics(status, projectId);
  const lit = rate === null ? 0 : Math.min(10, Math.ceil(rate / 2_000));
  return <div className="shell-v2-transport-bar" data-testid="shell-v2-transport-bar">
    {owner && <div className="shell-v2-transport-controls" role="group" aria-label="Run controls">
      {children}
      {project ? <>
        <KeepBuilding key={project.id} projectId={project.id} />
        <ShipWave key={project.id} projectName={project.name} />
      </> : <>
        <button type="button" disabled title="Open a project first">Keep building while I’m away</button>
        <button type="button" disabled title="Open a project first">Ship wave</button>
      </>}
    </div>}
    <div className="shell-v2-transport-metrics" aria-label="Run metrics">
      <span className="shell-v2-transport-rate" title="Scheduler-recorded tokens per minute between status reads">
        <span className="shell-v2-transport-vu" aria-hidden="true">
          {Array.from({ length: 10 }, (_, index) => <i key={index} data-lit={index < lit || undefined}
            style={{ height: (34 + index * 7) + "%" }} />)}
        </span>
        <span>{rate === null ? "—" : formatTokens(rate)} tok/min</span>
      </span>
      <span className="shell-v2-transport-spend" title="Recorded scheduler spend and configured cap">
        <span>Spend {metrics.spendLabel}</span>
        {metrics.spendFraction !== null && <progress aria-label="Spend against cap" value={metrics.spendFraction} max={1} />}
      </span>
      <span title={metrics.dueTitle}>Next due {metrics.dueAt
        ? <time dateTime={metrics.dueAt}>{metrics.dueLabel}</time> : "—"}</span>
    </div>
  </div>;
}
