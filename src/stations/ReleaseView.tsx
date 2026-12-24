import "./release.css";
import type { FeedEntry } from "../demo";
import type { BugsHits } from "../shellV2BugsHits";
import { StationSubbar, useStationFrameTitle, useStationMockFrame } from "../ShellV2StationFrame";
import { OWNER_ONLY_READ, readFailure } from "../ownerOnly.ts";
import { useRef, useState, type KeyboardEvent } from "react";
import type { ChannelAsk, FinishedItem, RequestChannel, PublishedReleaseRow, ReleaseCheckRow, ReleaseMeta, ReleaseRecord } from "./releaseLogic";

/** Where a hold stops: the newest commit with its ET date, or whether it is still being read or could not be. */
export type NewestWork = "reading" | "failed" | { commit: string; date: string | null };

export interface ReleaseMockViewProps {
  name: string;
  meta: ReleaseMeta;
  published: PublishedReleaseRow[];
  checks: ReleaseCheckRow[];
  /** Features finished since the newest version went out. */
  finished: FinishedItem[];
  /** How many more were finished behind the scenes; counted, not listed. */
  finishedBehind?: number;
  finishedLoading: boolean;
  finishedError: string | null;
  /** The Overlord chat can take a draft. */
  canChat: boolean;
  requestOpen: boolean;
  onToggleRequest: () => void;
  onRequest: (channel: RequestChannel) => void;
  /** The next version's release record, when one is written. */
  nextRecord: ReleaseRecord | null;
  recordsLoading: boolean;
  recordsError: string | null;
  channelAsk: ChannelAsk;
  questionsLoading: boolean;
  freezeEtLabel: string | null;
  bugsHits: BugsHits | null;
  bugsLoading: boolean;
  bugsError: string | null;
  loading?: boolean;
  error?: string | null;
  theme: "dark" | "light";
  ownerCanEdit: boolean;
  freezeOpen: boolean;
  newestWork: NewestWork;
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
  outRef?: (el: HTMLElement | null) => void;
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

const FINISHED_ROWS = 6;

/** Drafts a request for the Release Desk into the Overlord chat. Nothing is sent, and nothing is released, from here. */
function RequestPanel({ name, checks, onRequest, onClose }: { name: string; checks: ReleaseCheckRow[]; onRequest: (channel: RequestChannel) => void; onClose: () => void }) {
  const [channel, setChannel] = useState<RequestChannel>("beta");
  const open = checks.filter((c) => c.state !== "recorded" && c.id !== "channel");
  return (
    <form className="sr-mock-freeze-panel sr-mock-freeze-form mock-well" aria-label="Ask for a release" data-testid="release-request-panel" onSubmit={(e) => { e.preventDefault(); onRequest(channel); }}>
      <strong className="sr-mock-freeze-heading">Ask for a release of {name}</strong>
      <fieldset className="sr-mock-channels">
        <legend className="sr-mock-muted">Who should get it?</legend>
        <label><input type="radio" name="channel" autoFocus checked={channel === "beta"} onChange={() => setChannel("beta")} /> Beta testers</label>
        <label><input type="radio" name="channel" checked={channel === "stable"} onChange={() => setChannel("stable")} /> Everyone (stable)</label>
      </fieldset>
      {open.length > 0 && <span className="sr-mock-muted">Still open: {open.map((c) => c.label.toLowerCase()).join(", ")}. The Release Desk finishes these first.</span>}
      <span className="sr-mock-muted">This writes the request in the Overlord chat for you to read and send.</span>
      <div className="sr-mock-freeze-actions">
        <button type="submit" className="mock-b1" data-testid="release-request-draft">Write the request</button>
        <button type="button" className="mock-t" onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}

/** Stable per version, so the toolbar can open the newest release's report. */
export const releaseRowKey = (row: PublishedReleaseRow) => `pub-${row.version}`;

/** Final-mock Release view (active only under html[data-skin="final-mock"]). Never executes/publishes/tags/signs. */
export function ReleaseMockView(p: ReleaseMockViewProps) {
  const inMockFrame = useStationMockFrame();
  useStationFrameTitle(inMockFrame ? "Release: ship a version" : null);
  const isFrozen = Boolean(p.meta.commit);
  const newest = typeof p.newestWork === "object" ? p.newestWork : null;
  const latest = p.published[0] ?? null;
  const reading = p.recordsLoading || Boolean(p.loading);
  // The records decide what is out; the log only fills in when it names a version.
  const unread = p.recordsError ?? p.error ?? null;
  const ownerOnly = unread === OWNER_ONLY_READ;
  const bugSrc = p.theme === "light" ? "/ui/busts/bugs-light.png" : "/ui/busts/bugs.png";
  const sinceKnown = Boolean(latest?.etLabel);
  const reportsHeading = latest && sinceKnown ? `Reports since ${latest.version}` : "Open reports";
  const hits = p.bugsHits?.hits ?? [];
  const moreHits = p.bugsHits?.more ?? 0;
  const [allFinished, setAllFinished] = useState(false);
  const holdRef = useRef<HTMLButtonElement>(null);
  const requestRef = useRef<HTMLButtonElement>(null);
  const waiting = p.checks.filter((c) => c.state !== "recorded").length;
  const finished = allFinished ? p.finished : p.finished.slice(0, FINISHED_ROWS);
  const closeRequest = () => { p.onToggleRequest(); requestRef.current?.focus(); };
  const onPanelKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    e.preventDefault();
    e.stopPropagation();
    if (p.freezeBusy) return;
    if (p.requestOpen) closeRequest();
    else { p.onCloseFreeze(); holdRef.current?.focus(); }
  };
  const channelNote = p.channelAsk === "open" ? "Next one is waiting on you to pick its channel."
    : p.channelAsk === "none" ? "Nothing about a release is waiting on you." : p.questionsLoading ? "Checking your open questions…" : "Couldn't check your open questions.";

  const subbar = (
    <div className="sr-mock-sub">
      <div className="sr-mock-sub-left">
        <button
          ref={holdRef}
          type="button"
          className="mock-t sr-mock-sub-btn"
          data-testid="release-hold-btn"
          aria-expanded={p.freezeOpen}
          disabled={!p.ownerCanEdit || p.freezeBusy}
          title={p.ownerCanEdit ? undefined : "Only the owner can hold releases."}
          onClick={p.onToggleFreeze}
        >
          {isFrozen ? "Stop holding" : "Hold releases"}
        </button>
        <button type="button" className="mock-t sr-mock-sub-btn" disabled={!latest} title={latest ? undefined : ownerOnly ? `${OWNER_ONLY_READ}.` : unread ? "The releases could not be read." : "No release on record yet."} onClick={p.onLastReport}>
          Last report
        </button>
        <button type="button" className="mock-t sr-mock-sub-btn" disabled={!p.canChat} title={p.canChat ? undefined : "The Overlord is not running."} onClick={p.onAskOverlord}>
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

      <div className="sr-mock-panels" data-owns-escape={p.freezeOpen || p.requestOpen ? "" : undefined} onKeyDown={onPanelKey}>
      {p.requestOpen && <RequestPanel name={p.name} checks={p.checks} onRequest={p.onRequest} onClose={closeRequest} />}
      {p.freezeOpen && (
        <div className="sr-mock-freeze-panel mock-well" role="region" aria-label={isFrozen ? "Stop holding releases" : "Hold releases here"} data-testid="release-freeze-panel">
          {!p.ownerCanEdit ? (
            <div className="sr-mock-freeze-row">
              <span className="sr-mock-muted">Only the owner can hold releases.</span>
              <button type="button" className="mock-t" onClick={p.onCloseFreeze}>Close</button>
            </div>
          ) : isFrozen ? (
            <div className="sr-mock-freeze-confirm">
              <div className="sr-mock-freeze-info">
                <strong>Releases are held{p.meta.release ? ` · ${p.meta.release}` : ""}</strong>
                <span className="sr-mock-muted">
                  {p.freezeEtLabel ? `Held since ${p.freezeEtLabel}` : "Held"}
                </span>
                {p.meta.items.length > 0 && <span className="sr-mock-muted">{p.meta.items.join(", ")}</span>}
              </div>
              <div className="sr-mock-freeze-actions">
                <button type="button" className="mock-b1" disabled={p.freezeBusy} data-testid="release-unfreeze-confirm" onClick={p.onUnfreezeConfirm}>
                  {p.freezeBusy ? "Saving…" : "Stop holding"}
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
                const commit = newest ? newest.commit : String(data.get("commit") ?? "").trim();
                const release = String(data.get("release") ?? "").trim();
                const items = String(data.get("items") ?? "").split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
                p.onFreezeSubmit({ commit, ...(release ? { release } : {}), ...(items.length ? { items } : {}) });
              }}
            >
              <strong className="sr-mock-freeze-heading">Hold releases here</strong>
              <span className="sr-mock-muted">The next release stops at this point in the code. Anything added later waits for the one after.</span>
              <span className="sr-mock-muted" role="status" data-testid="release-newest-work">
                {newest ? `Up to the newest saved work${newest.date ? `, ${newest.date}` : ""}`
                  : p.newestWork === "reading" ? "Finding the newest saved work…"
                  : "Could not read the newest saved work. Enter it by hand."}
              </span>
              <div className="sr-mock-freeze-fields">
                {p.newestWork === "failed" && <label className="sr-mock-field">
                  <span>Saved work to stop at</span>
                  <input name="commit" required placeholder="Its code version id, like 5c0b1a9" disabled={p.freezeBusy} />
                </label>}
                <label className="sr-mock-field">
                  <span>Only for this version (optional)</span>
                  <input name="release" autoFocus placeholder="For example 1.4.0" disabled={p.freezeBusy} />
                </label>
                <label className="sr-mock-field sr-mock-field-wide">
                  <span>Ideas that may still go in (optional)</span>
                  <input name="items" placeholder="Idea numbers, like idea-12, idea-15" disabled={p.freezeBusy} />
                </label>
              </div>
              <div className="sr-mock-freeze-actions">
                <button type="submit" className="mock-b1" disabled={p.freezeBusy || p.newestWork === "reading"} data-testid="release-freeze-submit">
                  {p.freezeBusy ? "Saving…" : "Hold releases here"}
                </button>
                <button type="button" className="mock-t" disabled={p.freezeBusy} onClick={p.onCloseFreeze}>Cancel</button>
              </div>
            </form>
          )}
          {p.freezeError && <div className="sr-mock-error" role="alert">{p.freezeError}</div>}
        </div>
      )}
      </div>

      <div className="sr-mock-body">
        <div className="sr-mock-hero">
          <div className="sr-mock-hero-left">
            <div className="sr-mock-eyebrow">People have</div>
            <div className={`mock-px sr-mock-version${latest ? "" : " sr-mock-version-empty"}`} data-testid="release-meta">
              {latest?.version ?? (reading ? "Checking…" : ownerOnly ? "Not shown" : unread ? "Could not be read" : "No version on record")}
            </div>
            {p.meta.commit && (
              <div className="sr-mock-commit" data-testid="release-next-frozen">
                {p.meta.release ? `Next: ${p.meta.release}, frozen` : "Next one frozen"}
                {p.freezeEtLabel ? ` ${p.freezeEtLabel}` : ""}
              </div>
            )}
          </div>
          <div className="sr-mock-hero-right">
            <div className="sr-mock-hero-note" data-testid="release-channel-note">{channelNote}</div>
            {p.channelAsk === "open" && (
              <button type="button" className="mock-b1 sr-mock-cta" data-testid="release-pick-channel" onClick={p.onPickChannel}>
                Pick the channel
              </button>
            )}
            {p.channelAsk !== "open" && (
              <button ref={requestRef} type="button" className="mock-b1 sr-mock-cta" data-testid="release-request-btn" aria-expanded={p.requestOpen}
                disabled={!p.ownerCanEdit || !p.canChat}
                title={!p.ownerCanEdit ? "Only the owner can ask for a release." : p.canChat ? undefined : "The Overlord is not running."} onClick={p.onToggleRequest}>
                Ask for a release
              </button>
            )}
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
                <>
                  <p className="sr-mock-empty">No items frozen for the next release.{p.finished.length > 0 ? ` Finished ${latest && sinceKnown ? `since ${latest.version}` : "so far"}, so likely to go in:` : ""}</p>
                  {p.finishedError ? <p className={p.finishedError === OWNER_ONLY_READ ? "sr-mock-empty" : "sr-mock-error"} role={p.finishedError === OWNER_ONLY_READ ? undefined : "alert"}>{readFailure("Could not read finished work", p.finishedError)}</p>
                    : p.finishedLoading ? <p className="sr-mock-empty">Checking what was finished…</p> : null}
                  {p.finished.length > 0 && (
                    <ul className="sr-mock-list" data-testid="release-finished">
                      {finished.map((item) => (
                        <li key={item.key} className="sr-mock-item">
                          <span className="sr-mock-sq sr-mock-sq-recorded" aria-hidden="true" />
                          <span className="sr-mock-item-text">{item.name}</span>
                          <span className="sr-mock-item-meta">finished {p.formatEtTime(new Date(item.landedAt).toISOString())}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {(p.finishedBehind ?? 0) > 0 && (
                    <p className="sr-mock-empty" data-testid="release-finished-behind">
                      {p.finished.length > 0 ? "Plus" : "Finished:"} {p.finishedBehind!.toLocaleString("en-US")} behind-the-scenes {p.finishedBehind === 1 ? "change" : "changes"}.
                    </p>
                  )}
                  {p.finished.length > FINISHED_ROWS && (
                    <button type="button" className="mock-t sr-mock-more" data-testid="release-finished-toggle" aria-expanded={allFinished} onClick={() => setAllFinished((v) => !v)}>
                      {allFinished ? "Show fewer" : `Show ${p.finished.length - FINISHED_ROWS} more`}
                    </button>
                  )}
                </>
              )}
            </section>

            <section className="sr-mock-sec">
              <div className="sr-mock-sec-head">
                <h2 className="mock-px sr-mock-h">Before it can ship</h2>
                <span className="mock-rule" aria-hidden="true" />
                <span className="sr-mock-item-meta" data-testid="release-open-count">{waiting === 0 ? "all recorded" : `${waiting} still open`}</span>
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
          </div>

          <div className="sr-mock-col" ref={p.outRef}>
            <section className="sr-mock-sec">
              <div className="sr-mock-sec-head">
                <h2 className="mock-px sr-mock-h">Already out</h2>
                <span className="mock-rule" aria-hidden="true" />
              </div>
              {p.published.length > 0 ? (
                <ul className="sr-mock-out-list">
                  {p.published.map((row) => {
                    const key = releaseRowKey(row);
                    const open = p.expandedReportKey === key;
                    return (
                      <li key={key} className="sr-mock-out-row">
                        <div className="sr-mock-out-main">
                          <span className="mock-px sr-mock-out-ver">{row.version}</span>
                          {row.detail && <span className="sr-mock-out-det">{row.detail}</span>}
                          <button type="button" className="mock-t sr-mock-out-btn" aria-label={`Report for ${row.version}`} aria-expanded={open} onClick={() => p.onToggleReport(open ? null : key)}>
                            Report
                          </button>
                        </div>
                        {open && (
                          <div className="sr-mock-out-expand">
                            <p>{row.etLabel ? `Went out ${row.etLabel}.` : "No date on record."}</p>
                            {row.notes?.length ? row.notes.map((block, i) => (
                              <p key={i}><strong>{block.title ?? "Other changes"}</strong>{block.lines.length ? `: ${block.lines.length} ${block.lines.length === 1 ? "change" : "changes"}` : ""}</p>
                            )) : row.rawText && <p>{row.rawText}</p>}
                            {row.pageUrl && <p><a href={row.pageUrl} target="_blank" rel="noreferrer">Open the release page</a></p>}
                            {row.recordPath && <p>Full report: <code>{row.recordPath}</code></p>}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : reading ? (
                <p className="sr-mock-empty">Checking what is out…</p>
              ) : unread ? (
                <p className={ownerOnly ? "sr-mock-empty" : "sr-mock-error"} role={ownerOnly ? undefined : "alert"} data-testid="release-out-unread">{readFailure("Could not read which versions are out", unread)}</p>
              ) : (
                <p className="sr-mock-empty" data-testid="release-out-none">Nothing has gone out yet.</p>
              )}
              {p.published.length > 0 && !reading && p.recordsError && <p className="sr-mock-empty">Some versions may be missing here.</p>}
            </section>
          </div>

          <section className="sr-mock-sec">
            <div className="sr-mock-sec-head">
              <h2 className="mock-px sr-mock-h">What people will read</h2>
              <span className="mock-rule" aria-hidden="true" />
            </div>
            {p.recordsError ? (
              <p className={p.recordsError === OWNER_ONLY_READ ? "sr-mock-empty" : "sr-mock-error"} role={p.recordsError === OWNER_ONLY_READ ? undefined : "alert"}>{readFailure("Could not read the release notes", p.recordsError)}</p>
            ) : (
              <div
                className="sr-mock-notes-card"
                data-testid="release-notes"
                {...(p.nextRecord?.notes.length ? { tabIndex: 0, role: "region", "aria-label": `Notes for ${p.nextRecord.version}` } : {})}
              >
                {p.recordsLoading ? (
                  <p className="sr-mock-empty">Checking for release notes…</p>
                ) : p.nextRecord?.notes.length ? (
                  p.nextRecord.notes.map((block, i) => (
                    <div key={i} className="sr-mock-notes-block">
                      {block.title && <h3 className="sr-mock-notes-lead">{block.title}</h3>}
                      {block.lines.map((line, n) => <p key={n} className="sr-mock-notes-line">{line}</p>)}
                    </div>
                  ))
                ) : (
                  <>
                    <p className="sr-mock-empty">No release notes drafted yet.</p>
                    {p.meta.items.length > 0 && <p className="sr-mock-empty">The Release Desk writes them from the list above.</p>}
                  </>
                )}
              </div>
            )}
          </section>

          <section className="sr-mock-sec">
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
                      <img className="sr-mock-report-icon" src={bugSrc} alt="" width={48} height={48} />
                      <div className="sr-mock-report-copy">
                        <div className="sr-mock-report-title">{hit.title}</div>
                        <div className="sr-mock-report-meta">
                          {hit.buildTag}{et ? ` · ${et}` : ""}
                        </div>
                      </div>
                    </li>
                  );
                })}
                {moreHits > 0 && (
                  <li className="sr-mock-empty">+{moreHits} more open {moreHits === 1 ? "report" : "reports"}{sinceKnown ? ", some may be older" : ""}.</li>
                )}
              </ul>
            ) : (
              <p className="sr-mock-empty" data-testid="release-reports">{latest && sinceKnown ? `No open reports since ${latest.version}.` : "No open preview reports recorded."}</p>
            )}
          </section>
        </div>

        <div className="sr-mock-footer" data-testid="release-note">
          This page never builds, signs or publishes. The Release Desk does that, after you ask.
        </div>
      </div>
    </div>
  );
}
