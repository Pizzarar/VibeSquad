import "./release.css";
import type { FeedEntry } from "../demo";
import type { BugsHits } from "../shellV2BugsHits";
import { StationSubbar, useStationFrameTitle, useStationMockFrame } from "../ShellV2StationFrame";
import type { PublishedReleaseRow, ReleaseCheckRow, ReleaseMeta } from "./releaseLogic";

export interface ReleaseMockViewProps {
  name: string;
  meta: ReleaseMeta;
  lines: FeedEntry[];
  published: PublishedReleaseRow[];
  checks: ReleaseCheckRow[];
  freezeEtLabel: string | null;
  bugsHits: BugsHits | null;
  bugsLoading: boolean;
  bugsError: string | null;
  loading?: boolean;
  error?: string | null;
  theme: "dark" | "light";
  ownerCanEdit: boolean;
  freezeOpen: boolean;
  freezeBusy: boolean;
  freezeError: string | null;
  expandedReportKey: string | null;
  onToggleReport: (key: string | null) => void;
  onToggleFreeze: () => void;
  onCloseFreeze: () => void;
  onFreezeSubmit: (freeze: { commit: string; release?: string; items?: string[] }) => void;
  onUnfreezeConfirm: () => void;
  onPickChannel: () => void;
  onAskOverlord: () => void;
  onLastReport: () => void;
  reportsRef?: (el: HTMLElement | null) => void;
  formatEtTime: (ts?: string | null) => string | null;
}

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

/** Final-mock Release view (active only under html[data-skin="final-mock"]). Never executes/publishes/tags/signs. */
export function ReleaseMockView(p: ReleaseMockViewProps) {
  const inMockFrame = useStationMockFrame();
  useStationFrameTitle(inMockFrame ? "Release: ship a version" : null);
  const isFrozen = Boolean(p.meta.commit);
  const latestPublished = p.published[0] ?? null;
  const heroVersion = p.meta.release ?? latestPublished?.version ?? null;
  const heroEyebrow = p.meta.release ? (isFrozen ? "Frozen release" : "Release version") : latestPublished ? "People have" : "Current release";
  const bugSrc = p.theme === "light" ? "/ui/busts/bugs-light.png" : "/ui/busts/bugs.png";
  const reportsHeading = latestPublished ? `Reports since ${latestPublished.version}` : "Open reports";
  const hits = p.bugsHits?.hits ?? [];

  const subbar = (
    <div className="sr-mock-sub">
      <div className="sr-mock-sub-left">
        <button
          type="button"
          className="mock-t sr-mock-sub-btn"
          data-testid="release-hold-btn"
          aria-expanded={p.freezeOpen}
          disabled={!p.ownerCanEdit || p.freezeBusy}
          title={p.ownerCanEdit ? undefined : "Only the owner can hold or unfreeze release scope."}
          onClick={p.onToggleFreeze}
        >
          {isFrozen ? "Unfreeze releases" : "Hold releases"}
        </button>
        <button type="button" className="mock-t sr-mock-sub-btn" onClick={p.onLastReport}>
          Last report
        </button>
        <button type="button" className="mock-t sr-mock-sub-btn" onClick={p.onAskOverlord}>
          Ask Overlord
        </button>
      </div>
      <span className="sr-mock-sub-note">Only checked builds get signed</span>
    </div>
  );

  return (
    <div className={inMockFrame ? "station-release sr-mock-root" : "station-release sr-mock-root mock-win"} data-testid="release-station">
      {!inMockFrame && (
        <div className="mock-ramp sr-mock-titlebar">
          <span className="mock-px sr-mock-title">Release: ship a version</span>
          <span className="mock-win-btns" aria-hidden="true">
            <span className="mock-win-btn-min" />
            <span className="mock-win-btn-max" />
            <span className="mock-win-btn-close" />
          </span>
        </div>
      )}

      {inMockFrame ? <StationSubbar ownActions>{subbar}</StationSubbar> : subbar}

      {p.freezeOpen && (
        <div className="sr-mock-freeze-panel mock-well" role="region" aria-label={isFrozen ? "Unfreeze release scope" : "Freeze release scope"} data-testid="release-freeze-panel">
          {!p.ownerCanEdit ? (
            <div className="sr-mock-freeze-row">
              <span className="sr-mock-muted">Only the owner can change release scope.</span>
              <button type="button" className="mock-t" onClick={p.onCloseFreeze}>Close</button>
            </div>
          ) : isFrozen ? (
            <div className="sr-mock-freeze-confirm">
              <div className="sr-mock-freeze-info">
                <strong>Release scope frozen{p.meta.release ? ` · ${p.meta.release}` : ""}</strong>
                <span className="sr-mock-muted">
                  Commit <code>{p.meta.commit}</code>
                  {p.freezeEtLabel ? ` · ${p.freezeEtLabel}` : ""}
                </span>
                {p.meta.items.length > 0 && <span className="sr-mock-muted">{p.meta.items.join(", ")}</span>}
              </div>
              <div className="sr-mock-freeze-actions">
                <button type="button" className="mock-b1" disabled={p.freezeBusy} data-testid="release-unfreeze-confirm" onClick={p.onUnfreezeConfirm}>
                  {p.freezeBusy ? "Saving…" : "Unfreeze release scope"}
                </button>
                <button type="button" className="mock-t" disabled={p.freezeBusy} onClick={p.onCloseFreeze}>Cancel</button>
              </div>
            </div>
          ) : (
            <form
              className="sr-mock-freeze-form"
              onSubmit={(e) => {
                e.preventDefault();
                const data = new FormData(e.currentTarget);
                const commit = String(data.get("commit") ?? "").trim();
                const release = String(data.get("release") ?? "").trim();
                const items = String(data.get("items") ?? "").split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
                p.onFreezeSubmit({ commit, ...(release ? { release } : {}), ...(items.length ? { items } : {}) });
              }}
            >
              <strong className="sr-mock-freeze-heading">Freeze release scope</strong>
              <div className="sr-mock-freeze-fields">
                <label className="sr-mock-field">
                  <span>Commit</span>
                  <input name="commit" required placeholder="Commit hash" disabled={p.freezeBusy} />
                </label>
                <label className="sr-mock-field">
                  <span>Release version (optional)</span>
                  <input name="release" placeholder="Version label" disabled={p.freezeBusy} />
                </label>
                <label className="sr-mock-field sr-mock-field-wide">
                  <span>Items (optional)</span>
                  <input name="items" placeholder="idea-12, plan:docs/PLAN.md" disabled={p.freezeBusy} />
                </label>
              </div>
              <div className="sr-mock-freeze-actions">
                <button type="submit" className="mock-b1" disabled={p.freezeBusy} data-testid="release-freeze-submit">
                  {p.freezeBusy ? "Saving…" : "Freeze release scope"}
                </button>
                <button type="button" className="mock-t" disabled={p.freezeBusy} onClick={p.onCloseFreeze}>Cancel</button>
              </div>
            </form>
          )}
          {p.freezeError && <div className="sr-mock-error" role="alert">{p.freezeError}</div>}
        </div>
      )}

      <div className="sr-mock-body">
        <div className="sr-mock-hero">
          <div className="sr-mock-hero-left">
            <div className="sr-mock-eyebrow">{heroEyebrow}</div>
            <div className={`mock-px sr-mock-version${heroVersion ? "" : " sr-mock-version-empty"}`} data-testid="release-meta">
              {heroVersion ?? "Not specified"}
            </div>
            {p.meta.commit && (
              <div className="sr-mock-commit">
                Frozen at <code>{p.meta.commit}</code>
                {p.freezeEtLabel ? ` · ${p.freezeEtLabel}` : ""}
              </div>
            )}
          </div>
          <div className="sr-mock-hero-right">
            <div className="sr-mock-hero-note">
              {isFrozen ? "Scope is frozen. Pick the channel on Decide." : "Next one is waiting on you to pick its channel."}
            </div>
            <button type="button" className="mock-b1 sr-mock-cta" data-testid="release-pick-channel" onClick={p.onPickChannel}>
              Pick the channel
            </button>
          </div>
        </div>

        <div className="sr-mock-grid">
          <div className="sr-mock-col">
            <section className="sr-mock-sec">
              <div className="sr-mock-sec-head">
                <h2 className="mock-px sr-mock-h">Going into the next one</h2>
                <span className="mock-rule" aria-hidden="true" />
              </div>
              {p.meta.items.length > 0 ? (
                <ul className="sr-mock-list">
                  {p.meta.items.map((item) => (
                    <li key={item} className="sr-mock-item">
                      <span className="sr-mock-sq sr-mock-sq-scope" aria-hidden="true" />
                      <span className="sr-mock-item-text">{item}</span>
                      <span className="sr-mock-item-meta">in scope</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="sr-mock-empty">No items frozen for the next release.</p>
              )}
            </section>

            <section className="sr-mock-sec">
              <div className="sr-mock-sec-head">
                <h2 className="mock-px sr-mock-h">Before it can ship</h2>
                <span className="mock-rule" aria-hidden="true" />
              </div>
              <ul className="sr-mock-list">
                {p.checks.map((row) => (
                  <li key={row.id} className="sr-mock-item">
                    <span className={`sr-mock-sq sr-mock-sq-${row.state}`} aria-hidden="true" />
                    <span className="sr-mock-item-text">{row.label}</span>
                    <span className={`sr-mock-item-meta${row.state === "recorded" ? " sr-mock-meta-ok" : ""}`}>{row.note}</span>
                  </li>
                ))}
              </ul>
            </section>

            <section className="sr-mock-sec">
              <div className="sr-mock-sec-head">
                <h2 className="mock-px sr-mock-h">What people will read</h2>
                <span className="mock-rule" aria-hidden="true" />
              </div>
              <div className="sr-mock-notes-card">
                {p.meta.items.length > 0 ? (
                  <>
                    <div className="sr-mock-notes-lead">Frozen scope items (final notes come from Release Desk):</div>
                    <ul className="sr-mock-notes-list">
                      {p.meta.items.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <p className="sr-mock-empty">No release notes drafted yet.</p>
                )}
              </div>
            </section>
          </div>

          <div className="sr-mock-col">
            <section className="sr-mock-sec">
              <div className="sr-mock-sec-head">
                <h2 className="mock-px sr-mock-h">Already out</h2>
                <span className="mock-rule" aria-hidden="true" />
              </div>
              {p.error ? (
                <p className="sr-mock-error" role="alert">Could not load the team feed: {p.error}</p>
              ) : p.loading ? (
                <p className="sr-mock-empty">Loading release log…</p>
              ) : p.published.length > 0 ? (
                <ul className="sr-mock-out-list">
                  {p.published.map((row, idx) => {
                    const key = `pub-${row.ts}-${idx}`;
                    const open = p.expandedReportKey === key;
                    return (
                      <li key={key} className="sr-mock-out-row">
                        <div className="sr-mock-out-main">
                          <span className="mock-px sr-mock-out-ver">{row.version}</span>
                          {row.detail && <span className="sr-mock-out-det">{row.detail}</span>}
                          <button type="button" className="mock-t sr-mock-out-btn" aria-expanded={open} onClick={() => p.onToggleReport(open ? null : key)}>
                            Report
                          </button>
                        </div>
                        {open && (
                          <div className="sr-mock-out-expand">
                            {row.etLabel && <span className="sr-mock-muted">{row.etLabel} · </span>}
                            {row.rawText}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : p.lines.length > 0 ? (
                <>
                  <ul className="sr-mock-log-list" data-testid="release-lines">
                    {p.lines.map((l, i) => {
                      const key = `log-${l.ts}-${i}`;
                      const open = p.expandedReportKey === key;
                      const et = p.formatEtTime(l.ts);
                      return (
                        <li key={key} className="sr-mock-log-row">
                          <div className="sr-mock-log-main">
                            <span className="sr-mock-log-text">{l.text}</span>
                            <button type="button" className="mock-t sr-mock-out-btn" aria-expanded={open} onClick={() => p.onToggleReport(open ? null : key)}>
                              Report
                            </button>
                          </div>
                          {open && (
                            <div className="sr-mock-out-expand">
                              {et ? `${et} · ` : ""}{l.ts} {l.text}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                  <p className="sr-mock-window-note">Log window is limited and may be incomplete.</p>
                </>
              ) : (
                <p className="sr-mock-empty" data-testid="release-lines">No release-related lines in the recent log.</p>
              )}
            </section>

            <section className="sr-mock-sec" ref={p.reportsRef}>
              <div className="sr-mock-sec-head">
                <h2 className="mock-px sr-mock-h">{reportsHeading}</h2>
                <span className="mock-rule" aria-hidden="true" />
              </div>
              {p.bugsError ? (
                <p className="sr-mock-error" role="alert">Could not load preview reports: {p.bugsError}</p>
              ) : p.bugsLoading ? (
                <p className="sr-mock-empty">Loading preview reports…</p>
              ) : hits.length > 0 ? (
                <ul className="sr-mock-report-list" data-testid="release-reports">
                  {hits.map((hit) => {
                    const et = p.formatEtTime(hit.createdAt);
                    return (
                      <li key={hit.id} className="sr-mock-report-row">
                        <img className="sr-mock-report-icon" src={bugSrc} alt="" width={40} height={40} />
                        <div className="sr-mock-report-copy">
                          <div className="sr-mock-report-title">{hit.title}</div>
                          <div className="sr-mock-report-meta">
                            {hit.buildTag}{et ? ` · ${et}` : ""}
                          </div>
                        </div>
                      </li>
                    );
                  })}
                  {p.bugsHits && p.bugsHits.more > 0 && (
                    <li className="sr-mock-empty">+{p.bugsHits.more} more open preview {p.bugsHits.more === 1 ? "report" : "reports"}.</li>
                  )}
                </ul>
              ) : (
                <p className="sr-mock-empty" data-testid="release-reports">No open preview reports recorded.</p>
              )}
            </section>
          </div>
        </div>

        <div className="sr-mock-footer" data-testid="release-note">
          Releases are requested and verified by the Release Desk. This station only displays recorded info.
        </div>
      </div>
    </div>
  );
}
