import "./release.css";
import type { ReleaseReadiness } from "./releaseLogic";

const MARK = { ok: "✓", bad: "✕", wait: "…", unknown: "?" } as const;
const FEED_STAGES = new Set(["review", "blockers", "desk"]);

export function ReleaseReadinessView({ name, r, loading = false, error = null }: { name: string; r: ReleaseReadiness; loading?: boolean; error?: string | null }) {
  const unverified = loading || !!error; // feed-derived facts are not known yet / could not be read
  const feedNote = loading ? "Checking…" : "Couldn't read, status unknown";
  const chip = unverified ? [loading ? "Checking…" : "Status unknown", "sr-chip-wait"]
    : r.state === "ready" ? ["Ready for the Release Desk", "sr-chip-landed"]
    : r.state === "unknown" ? ["Readiness unknown", "sr-chip-wait"] : ["Not ready", "sr-chip-wait"];
  return (
    <div className="station-release" data-testid="release-station">
      <div className="sr-bar">
        <b>{name}</b>
        <span className="sr-kind">{r.channel ?? "channel unspecified"}</span>
        <span className="sr-kind">{r.version ? `v${r.version}` : "version unspecified"}</span>
        <span className="sr-grow" />
        <span className={`sr-chip ${chip[1]}`} data-testid="release-ready">{chip[0]}</span>
      </div>
      {error && <div className="sr-status sr-ccoral" role="alert">Could not load the team feed: {error}</div>}
      {loading && <div className="sr-status">Loading…</div>}
      <div className="sr-pipe" data-testid="release-stages">
        {r.stages.map((s0) => {
          const s = unverified && FEED_STAGES.has(s0.key) ? { ...s0, status: "unknown" as const, note: feedNote } : s0;
          return (
          <div key={s.key} className={`sr-stg ${s.status === "unknown" ? "wait" : s.status}`} data-stage={s.key} data-status={s.status}>
            <b>{s.label}</b>
            <span className="sr-xs sr-tx2">{MARK[s.status]} {s.note}</span>
          </div>
          );
        })}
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
            {unverified ? <span className="sr-dim">{feedNote}</span>
              : <>
                {r.blockers.map((b) => <div key={b.ts + b.text} className="sr-sm sr-ccoral">{b.text}</div>)}
                {!r.blockers.length && <span className="sr-dim">{r.blockersKnown ? "None." : "Unknown (log window limited)."}</span>}
                {r.blockers.length > 0 && !r.blockersKnown && <span className="sr-dim">More may exist (log window limited).</span>}
              </>}
          </div>
        </section>
        <section className="sr-box">
          <div className="sr-bh">Last release</div>
          <div className="sr-bb sr-scr">
            {unverified ? <span className="sr-dim">{feedNote}</span> : r.lastRelease ? <span className="sr-sm">{r.lastRelease.text}</span> : <span className="sr-dim">No release recorded in the feed.</span>}
          </div>
        </section>
      </div>
      <div className="sr-status" data-testid="release-note">Releases are requested through the Release Desk. This station only shows readiness.</div>
    </div>
  );
}
