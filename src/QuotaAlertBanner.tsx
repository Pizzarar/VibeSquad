import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { isAndroidUserAgent, isPhoneShell } from "./phoneShell";
import { dismissPhoneQuotaKey, setPhoneQuotaWarnings, usePhoneQuotaDismissals } from "./phoneQuotaStore";
import {
  phoneQuotaDismissKey,
  phoneTripwireDismissKey,
  pruneDismissed,
  providerLabel,
  quotaAlertKey,
  quotaAlertLevel,
  quotaAlertText,
  requestOpenUsage,
  tripwireAlertLevel,
  tripwireResetsAt,
  visiblePhoneQuotaAlerts,
  visiblePhoneTripwireAlerts,
  visibleQuotaAlerts,
  QUOTA_ALERTS_URL,
  QUOTA_DISMISS_KEY,
  type QuotaAlert,
  type TripwireAlert,
} from "./usageHelpers";
import type { MouseEvent, ReactNode } from "react";
import "./QuotaAlertBanner.css";

const POLL_MS = 60_000;
const readDismissed = (): string[] => {
  try { const v = JSON.parse(localStorage.getItem(QUOTA_DISMISS_KEY) || "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; }
};
const subscribePhone = (notify: () => void) => {
  window.addEventListener("resize", notify);
  return () => window.removeEventListener("resize", notify);
};
const readPhone = () => typeof window !== "undefined" && isPhoneShell(isAndroidUserAgent(), window.innerWidth);

function compareQuotaUrgency(a: QuotaAlert, b: QuotaAlert): number {
  if (b.usedPct !== a.usedPct) return b.usedPct - a.usedPct;
  const ta = a.resetsAt ? Date.parse(a.resetsAt) : Infinity;
  const tb = b.resetsAt ? Date.parse(b.resetsAt) : Infinity;
  return (Number.isFinite(ta) ? ta : Infinity) - (Number.isFinite(tb) ? tb : Infinity);
}

function phoneCompactQuotaText(a: QuotaAlert, now: number): string {
  const left = Math.max(0, Math.round(100 - a.usedPct));
  const label = `${providerLabel(a.provider)} ${a.window}`;
  const t = a.resetsAt ? Date.parse(a.resetsAt) : NaN;
  if (!Number.isFinite(t)) return `${label}: ${left}% left`;
  const mins = Math.max(0, Math.floor((t - now) / 60_000));
  const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), m = mins % 60;
  const rel = d > 0 ? `${d}d` : h > 0 ? `${h}h` : `${m}m`;
  return `${label}: ${left}% left · resets ${rel}`;
}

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
  const isPhone = useSyncExternalStore(subscribePhone, readPhone, () => false);
  const detectCockpit = useCallback((node: HTMLDivElement | null) => {
    if (node) setCompact(Boolean(node.closest('.boring-app[data-shell="v2"][data-cockpit]')));
  }, []);
  const [alerts, setAlerts] = useState<QuotaAlert[]>(testAlerts ?? []);
  const [tripwires, setTripwires] = useState<TripwireAlert[]>([]);
  const [dismissed, setDismissed] = useState<string[]>(readDismissed);
  const phoneDismissed = usePhoneQuotaDismissals();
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
  const shown = isPhone
    ? visiblePhoneQuotaAlerts(alerts, phoneDismissed, now)
    : visibleQuotaAlerts(alerts, dismissed, now);
  const shownTrip = isPhone
    ? visiblePhoneTripwireAlerts(tripwires, phoneDismissed, now)
    : tripwires.filter((w) => typeof w?.key === "string" && typeof w?.text === "string" && !dismissed.includes(w.key));
  const count = shown.length + shownTrip.length;
  const stoppedQuota = isPhone ? shown.filter((a) => quotaAlertLevel(a) === "stopped") : [];
  const warningQuota = isPhone ? shown.filter((a) => quotaAlertLevel(a) === "warning") : [];
  const stoppedTrip = isPhone ? shownTrip.filter((w) => tripwireAlertLevel(w) === "stopped") : [];
  const warningTrip = isPhone ? shownTrip.filter((w) => tripwireAlertLevel(w) === "warning") : [];
  const stoppedCount = stoppedQuota.length + stoppedTrip.length;
  const warningCount = warningQuota.length + warningTrip.length;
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
  const dismissTrip = (w: TripwireAlert) => {
    if (isPhone) {
      dismissPhoneQuotaKey(phoneTripwireDismissKey(w), tripwireResetsAt(w), now);
      return;
    }
    const next = [...dismissed, w.key];
    setDismissed(next);
    try { localStorage.setItem(QUOTA_DISMISS_KEY, JSON.stringify(next)); } catch { /* storage unavailable */ }
  };
  const dismiss = (a: QuotaAlert) => {
    if (isPhone) {
      dismissPhoneQuotaKey(phoneQuotaDismissKey(a), a.resetsAt, now);
      return;
    }
    const next = pruneDismissed([...dismissed, quotaAlertKey(a)], now);
    setDismissed(next);
    try { localStorage.setItem(QUOTA_DISMISS_KEY, JSON.stringify(next)); } catch { /* storage unavailable */ }
  };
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

  const phoneStripHost = isPhone && canOpenUsage && !compact;
  useLayoutEffect(() => {
    if (!phoneStripHost) return;
    const root = document.getElementById("root");
    if (!root) return;
    root.classList.add("phone-cockpit-root");
    return () => root.classList.remove("phone-cockpit-root");
  }, [phoneStripHost]);
  useEffect(() => {
    if (!phoneStripHost) return;
    setPhoneQuotaWarnings(warningCount);
  }, [phoneStripHost, warningCount]);
  useEffect(() => {
    if (!phoneStripHost) return;
    return () => setPhoneQuotaWarnings(0);
  }, [phoneStripHost]);

  // On phones outside the Usage overlay (canOpenUsage=true): early warnings sit as a ⚠ badge on ⋯ (and inside ⋯ > Usage);
  // keep a top row only when work has really stopped on a limit (blocked/capped), with a dismissible X (>=44px).
  if (phoneStripHost) {
    if (stoppedCount === 0) return <>{children}{readOnlyBanner}</>;
    const topQuota = [...stoppedQuota].sort(compareQuotaUrgency)[0];
    const topTrip = topQuota ? null : stoppedTrip[0];
    const leadText = topQuota ? phoneCompactQuotaText(topQuota, now) : topTrip!.text;
    const more = stoppedCount - 1;
    const fullAria = `${topQuota ? quotaAlertText(topQuota, now) : topTrip!.text}${more > 0 ? ` Plus ${more} more stopped limit${more === 1 ? "" : "s"}.` : ""} Tap to open limits and usage.`;
    const dismissLabel = topQuota ? `${providerLabel(topQuota.provider)} ${topQuota.window} stopped alert` : `${topTrip!.kind} stopped alert`;
    return (
      <>
        <div
          className="phone-quota-strip"
          data-testid="phone-quota-strip"
          data-android={isAndroidUserAgent() ? "true" : undefined}
        >
          <div className="phone-quota-row">
            <button
              type="button"
              className="phone-quota-trigger"
              data-testid="phone-quota-trigger"
              role="alert"
              aria-label={fullAria}
              onClick={requestOpenUsage}
            >
              <span className="phone-quota-icon" aria-hidden="true">⚠</span>
              <span className="phone-quota-text">{leadText}</span>
              {more > 0 && <span className="phone-quota-more" data-testid="phone-quota-more">+{more} more</span>}
              <span className="phone-quota-chevron" aria-hidden="true">›</span>
            </button>
            <button
              type="button"
              className="phone-quota-dismiss"
              data-testid="phone-quota-dismiss"
              aria-label={`Dismiss ${dismissLabel}`}
              onClick={() => { if (topQuota) dismiss(topQuota); else if (topTrip) dismissTrip(topTrip); }}
            >
              ✕
            </button>
          </div>
        </div>
        {children}
        {readOnlyBanner}
      </>
    );
  }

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
            <button type="button" className="quota-alert-dismiss" aria-label={`Dismiss ${w.kind} alert`} onClick={(event) => { moveFocusAfterDismiss(event); dismissTrip(w); }}>✕</button>
          </div>
        </div>
      ))}
    </div>
  ) : null;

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
