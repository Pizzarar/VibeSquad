import { useEffect, useState } from "react";
import { pruneDismissed, requestOpenUsage, quotaAlertKey, quotaAlertText, QUOTA_DISMISS_KEY, QUOTA_ALERTS_URL, visibleQuotaAlerts, type QuotaAlert } from "./usageHelpers";
import "./QuotaAlertBanner.css";

const POLL_MS = 60_000;
const readDismissed = (): string[] => {
  try { const v = JSON.parse(localStorage.getItem(QUOTA_DISMISS_KEY) || "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; }
};

/** usa-48: red banner per active quota alert (usage payload `quotaAlerts`). App-level; polls lightly and tolerates failures. */
export function QuotaAlertBanner({ canOpenUsage = true, testAlerts }: { canOpenUsage?: boolean; testAlerts?: QuotaAlert[] }) {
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
  if (!shown.length && !shownTrip.length) return null;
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
  return (
    <div className="quota-alerts" data-testid="quota-alerts">
      {shown.map((a) => (
        <div key={quotaAlertKey(a)} className="quota-alert" role="alert" data-testid="quota-alert" data-provider={a.provider} data-window={a.window}>
          <span className="quota-alert-text">{quotaAlertText(a, now)}</span>
          <div className="quota-alert-actions">
            {canOpenUsage && <button type="button" className="quota-alert-open" data-testid="quota-alert-open" onClick={requestOpenUsage}>Open Usage</button>}
            <button type="button" className="quota-alert-dismiss" data-testid="quota-alert-dismiss" aria-label={`Dismiss ${a.provider} ${a.window} quota alert`} onClick={() => dismiss(a)}>✕</button>
          </div>
        </div>
      ))}
      {shownTrip.map((w) => (
        <div key={w.key} className="quota-alert" role="alert" data-testid="tripwire-alert" data-kind={w.kind}>
          <span className="quota-alert-text">{w.text}</span>
          <div className="quota-alert-actions">
            {canOpenUsage && <button type="button" className="quota-alert-open" onClick={requestOpenUsage}>Open Usage</button>}
            <button type="button" className="quota-alert-dismiss" aria-label={`Dismiss ${w.kind} alert`} onClick={() => dismissTrip(w.key)}>✕</button>
          </div>
        </div>
      ))}
    </div>
  );
}
