import "./release.css";
import type { ReleaseReadiness } from "./releaseLogic";

const MARK = { ok: "✓", bad: "✕", wait: "…" } as const;

export function ReleaseReadinessView({ name, r, loading = false, error = null }: { name: string; r: ReleaseReadiness; loading?: boolean; error?: string | null }) {
  return (
    <div className="station-release" data-testid="release-station">
      <div className="sr-bar">
        <b>{name}</b>
        <span className="sr-kind">{r.channel}</span>
        {r.version && <span className="sr-kind">v{r.version}</span>}
        <span className="sr-grow" />
        <span className={`sr-chip ${r.ready ? "sr-chip-landed" : "sr-chip-wait"}`} data-testid="release-ready">
          {r.ready ? "Ready for the Release Desk" : "Not ready"}
        </span>
      </div>
      {error && <div className="sr-status sr-ccoral" role="alert">Could not load the team feed: {error}</div>}
      {loading && <div className="sr-status">Loading…</div>}
      <div className="sr-pipe" data-testid="release-stages">
        {r.stages.map((s) => (
          <div key={s.key} className={`sr-stg ${s.status}`} data-stage={s.key} data-status={s.status}>
            <b>{s.label}</b>
            <span className="sr-xs sr-tx2">{MARK[s.status]} {s.note}</span>
          </div>
        ))}
      </div>
      <div className="sr-rlg">
        <section className="sr-box">
          <div className="sr-bh">Change list</div>
          <div className="sr-bb sr-scr">
            {r.items.length ? <ul className="sr-notes">{r.items.map((i) => <li key={i}>{i}</li>)}</ul> : <span className="sr-dim">No items frozen for this release.</span>}
          </div>
        </section>
        <section className="sr-box">
          <div className="sr-bh">Open blockers</div>
          <div className="sr-bb sr-scr">
            {r.blockers.length ? r.blockers.map((b) => <div key={b.ts + b.text} className="sr-sm sr-ccoral">{b.text}</div>) : <span className="sr-dim">None.</span>}
          </div>
        </section>
        <section className="sr-box">
          <div className="sr-bh">Last release</div>
          <div className="sr-bb sr-scr">
            {r.lastRelease ? <span className="sr-sm">{r.lastRelease.text}</span> : <span className="sr-dim">No release recorded in the feed.</span>}
          </div>
        </section>
      </div>
      <div className="sr-status" data-testid="release-note">Releases are requested through the Release Desk. This station only shows readiness.</div>
    </div>
  );
}
