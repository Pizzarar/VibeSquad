import { useCallback, useEffect, useId, useRef, useState } from "react";
import { pruneDismissed, requestOpenUsage, quotaAlertKey, quotaAlertText, QUOTA_DISMISS_KEY, QUOTA_ALERTS_URL, visibleQuotaAlerts, type QuotaAlert } from "./usageHelpers";
import type { MouseEvent, ReactNode } from "react";
import "./QuotaAlertBanner.css";

const POLL_MS = 60_000;
const readDismissed = (): string[] => {
  try { const v = JSON.parse(localStorage.getItem(QUOTA_DISMISS_KEY) || "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; }
};

/** usa-48: red banner per active quota alert (usage payload `quotaAlerts`). App-level; polls lightly and tolerates failures. */
export function QuotaAlertBanner({ canOpenUsage = true, testAlerts, readOnly = false, children }: {
  canOpenUsage?: boolean;
  testAlerts?: QuotaAlert[];
  readOnly?: boolean;
  /** Other notices positioned between the quota and read-only banners in Classic. */
  children?: ReactNode;
}) {
  const panelId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  const detectCockpit = useCallback((node: HTMLDivElement | null) => {
    if (node) setCompact(Boolean(node.closest('.boring-app[data-shell="v2"][data-cockpit]')));
  }, []);
  const [alerts, setAlerts] = useState<QuotaAlert[]>(testAlerts ?? []);
  const [tripwires, setTripwires] = useState<{ key: string; kind: string; text: string }[]>([]);
  const [dismissed, setDismissed] = useState<string[]>(readDismissed);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (testAlerts) return;
    let live = true;
    const load = async () => {
      try {
        const res = await fetch(QUOTA_ALERTS_URL);
        if (!res.ok) return;
        const j = await res.json();
        if (live && Array.isArray(j?.quotaAlerts)) {
          setAlerts(j.quotaAlerts);
          setTripwires(Array.isArray(j?.tripwireAlerts) ? j.tripwireAlerts : []); // usa-98 burn / wow lines; absent/empty clears expired ones
        }
      } catch { /* endpoint slow/down: keep last alerts */ }
    };
    void load();
    const t = setInterval(load, POLL_MS);
    return () => { live = false; clearInterval(t); };
  }, [testAlerts]);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []);
  const shown = visibleQuotaAlerts(alerts, dismissed, now);
  const shownTrip = tripwires.filter((w) => typeof w?.key === "string" && typeof w?.text === "string" && !dismissed.includes(w.key));
  const count = shown.length + shownTrip.length;
  const openUsage = () => {
    panel.current?.hidePopover();
    requestOpenUsage();
  };
  const moveFocusAfterDismiss = (event: MouseEvent<HTMLButtonElement>) => {
    if (!panel.current || document.activeElement !== event.currentTarget) return;
    const buttons = Array.from(panel.current.querySelectorAll<HTMLButtonElement>(".quota-alert-dismiss"));
    const index = buttons.indexOf(event.currentTarget);
    const next = buttons[index + 1] ?? buttons[index - 1];
    if (next) {
      next.focus();
    } else if (readOnly) {
      panel.current.querySelector<HTMLButtonElement>(".cockpit-alert-close")?.focus();
    } else {
      const main = panel.current.closest("main");
      panel.current.hidePopover();
      main?.focus();
    }
  };
  const dismissTrip = (key: string) => {
    const next = [...dismissed, key];
    setDismissed(next);
    try { localStorage.setItem(QUOTA_DISMISS_KEY, JSON.stringify(next)); } catch { /* storage unavailable */ }
  };
  const dismiss = (a: QuotaAlert) => {
    const next = pruneDismissed([...dismissed, quotaAlertKey(a)], now);
    setDismissed(next);
    try { localStorage.setItem(QUOTA_DISMISS_KEY, JSON.stringify(next)); } catch { /* storage unavailable */ }
  };
  const quota = count > 0 ? (
    <div className="quota-alerts" data-testid="quota-alerts" ref={compact ? undefined : detectCockpit}>
      {shown.map((a) => (
        <div key={quotaAlertKey(a)} className="quota-alert" role="alert" data-testid="quota-alert" data-provider={a.provider} data-window={a.window}>
          <span className="quota-alert-text">{quotaAlertText(a, now)}</span>
          <div className="quota-alert-actions">
            {canOpenUsage && <button type="button" className="quota-alert-open" data-testid="quota-alert-open" onClick={openUsage}>Open Usage</button>}
            <button type="button" className="quota-alert-dismiss" data-testid="quota-alert-dismiss" aria-label={`Dismiss ${a.provider} ${a.window} quota alert`} onClick={(event) => { moveFocusAfterDismiss(event); dismiss(a); }}>✕</button>
          </div>
        </div>
      ))}
      {shownTrip.map((w) => (
        <div key={w.key} className="quota-alert" role="alert" data-testid="tripwire-alert" data-kind={w.kind}>
          <span className="quota-alert-text">{w.text}</span>
          <div className="quota-alert-actions">
            {canOpenUsage && <button type="button" className="quota-alert-open" onClick={openUsage}>Open Usage</button>}
            <button type="button" className="quota-alert-dismiss" aria-label={`Dismiss ${w.kind} alert`} onClick={(event) => { moveFocusAfterDismiss(event); dismissTrip(w.key); }}>✕</button>
          </div>
        </div>
      ))}
    </div>
  ) : null;

  const readOnlyBanner = readOnly && (
    <div
      ref={compact || count ? undefined : detectCockpit}
      className={compact ? "cockpit-alert-read-only" : "read-only-banner"}
      data-testid="read-only-banner"
      role="alert"
      style={compact ? undefined : { gridColumn: "1 / -1", background: "#ffb000", color: "#05060d", fontWeight: 800, padding: "6px 12px", textAlign: "center" }}
    >
      Read-only: this tab has no VibeSquad local token. Open VibeSquad from its launcher or desktop app, or run vs open.
    </div>
  );

  if (!compact || (!count && !readOnly)) return <>{quota}{children}{readOnlyBanner}</>;

  const summary = [
    count ? `${count} quota alert${count === 1 ? "" : "s"}` : "",
    readOnly ? "Read-only tab" : "",
  ].filter(Boolean).join(" · ");
  return (
    <>
      <div className="cockpit-alert-strip" data-testid="cockpit-alert-strip" data-quota={count > 0 || undefined} ref={detectCockpit}>
        <span className="cockpit-alert-announcement" role={count ? "alert" : "status"}>{summary}</span>
        <button type="button" className="cockpit-alert-trigger" popoverTarget={panelId}>
          <span>{summary}</span><span aria-hidden="true">▾</span>
        </button>
        <div id={panelId} ref={panel} className="cockpit-alert-details" data-testid="cockpit-alert-details" popover="auto" role="region" aria-label="Alert details">
          <button type="button" className="cockpit-alert-close" popoverTarget={panelId} popoverTargetAction="hide" aria-label="Close alert details">✕</button>
          {quota}
          {readOnlyBanner}
        </div>
      </div>
      {children}
    </>
  );
}
