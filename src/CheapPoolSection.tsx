import { useState } from "react";
import { usePref } from "./prefs";
import { cheapPoolRows, cheapPoolLimitsText, cheapPoolSummary, usageOpenKey, type CheapPool } from "./usageHelpers";

/** usa-127: collapsed-by-default cheap-pool weekly savings (Routing tab, Normal mode only). Values are API-equivalent, not billed. */
export function CheapPoolSection({ cp }: { cp: CheapPool | null | undefined }) {
  const [vibe] = usePref("app.vibe");
  const key = usageOpenKey("cheap-pool");
  const [open, setOpen] = useState<boolean>(() => { try { return localStorage.getItem(key) === "1"; } catch { return false; } });
  if (vibe !== "boring" || !cp) return null;
  const rows = cheapPoolRows(cp);
  const limits = cheapPoolLimitsText(cp);
  return (
    <details className="usage-panel usage-routing-sec usage-cheap-pool" data-testid="usage-cheap-pool" open={open} onToggle={(e) => { const o = (e.currentTarget as HTMLDetailsElement).open; setOpen(o); try { localStorage.setItem(key, o ? "1" : "0"); } catch { /* storage unavailable */ } }}>
      <summary className="usage-panel-head" data-testid="usage-cheap-pool-summary">Cheap-pool weekly savings <span className="small muted">· {cheapPoolSummary(cp)} · API-equivalent</span></summary>
      {rows.length === 0 ? <div className="usage-empty muted small">No cheap-pool weeks recorded yet.</div> : (
        <div className="usage-table-wrap">
          <table className="usage-table usage-cheap-pool-table" data-testid="usage-cheap-pool-table">
            <caption className="usage-sr">Cheap-pool usage per ISO week; dollar values are API-equivalent, not billed</caption>
            <thead><tr><th scope="col">Week</th><th scope="col" className="num">Runs</th><th scope="col" className="num">Tokens</th><th scope="col" className="num">Claude-equiv</th><th scope="col" className="num">GPT-equiv</th><th scope="col" className="num">1st-try PASS</th><th scope="col">Pricing</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.week} data-testid="usage-cheap-pool-row" data-week={r.week} data-partial={r.partial ? "1" : "0"}>
                  <th scope="row">{r.week}{r.partial && <span className="small muted usage-cheap-pool-note" data-testid="usage-cheap-pool-partial">(partial)</span>}{r.gaps > 0 && <span className="small muted usage-cheap-pool-note" data-testid="usage-cheap-pool-gaps">{r.gaps} {r.gaps === 1 ? "day" : "days"} missing pool split</span>}</th>
                  <td className="num">{r.runs}</td><td className="num">{r.tokens}</td><td className="num">{r.claudeEquiv}</td><td className="num">{r.gptEquiv}</td>
                  <td className="num">{r.passRate}{r.smallSample && <span className="small muted"> (small sample)</span>}</td>
                  <td><span className="small muted" data-testid="usage-cheap-pool-pricing">{r.pricing}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {limits && <div className="small muted" data-testid="usage-cheap-pool-limits">Pool limits: {limits}</div>}
      {cp.scope?.activity === "all-squads" && <div className="small muted">Runs/tokens/$ cover all Squads; PASS covers {cp.scope.passRate}.</div>}
    </details>
  );
}
