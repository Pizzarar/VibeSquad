import "./release.css";
import type { FeedEntry } from "../demo";
import type { ReleaseMeta } from "./releaseLogic";

/** Pure display. Never asserts a release is ready; the Release Desk requests and verifies releases. */
export function ReleaseInfoView({ name, meta, lines, loading = false, error = null }: { name: string; meta: ReleaseMeta; lines: FeedEntry[]; loading?: boolean; error?: string | null }) {
  return (
    <div className="station-release" data-testid="release-station">
      <div className="sr-bar">
        <b>{name}</b>
        <span className="sr-kind" data-testid="release-meta">{meta.release ?? "release unspecified"}</span>
        <span className="sr-kind">{meta.commit ?? "commit unspecified"}</span>
      </div>
      {error && <div className="sr-status sr-ccoral" role="alert">Could not load the team feed: {error}</div>}
      {loading && <div className="sr-status">Loading…</div>}
      <div className="sr-rlg">
        <section className="sr-box">
          <div className="sr-bh">Change list</div>
          <div className="sr-bb sr-scr">
            {meta.items.length ? <ul className="sr-notes">{meta.items.map((i) => <li key={i}>{i}</li>)}</ul> : <span className="sr-dim">No items frozen for this release.</span>}
          </div>
        </section>
        <section className="sr-box">
          <div className="sr-bh">Recent log lines — the log window is limited and may be incomplete</div>
          <div className="sr-bb sr-scr" data-testid="release-lines">
            {loading || error ? <span className="sr-dim">{loading ? "Checking…" : "Couldn't read the log."}</span>
              : lines.length ? lines.map((l, i) => <div key={`${l.ts}-${i}`} className="sr-sm">{l.ts} {l.text}</div>)
              : <span className="sr-dim">No release-related lines in the recent log.</span>}
          </div>
        </section>
      </div>
      <div className="sr-status" data-testid="release-note">Releases are requested and verified by the Release Desk. This station only displays information.</div>
    </div>
  );
}
