import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { USAGE_LIMITS_URL, type UsageLimits, takePendingUsageScroll, sortProviderLimits, sortProviders, providerModels, type ProfileRow, providerLimitText, roleProviderGrid, gridCellDetail, failoverLogRows, failoverMoveText, failoverHeaderText, failoverSeams, failoverSummaryText, shadowSummaryText, familyLabel, stormsRecent, FAILOVER_WHY_LABEL, reviewMatrixModel, providerUsageText, providerBoxes, boxCreditLines, boxSubCapLines, boxPlanStatusLines, overviewMeter, type BoxBar, type BoxSub, type ProviderBox, providerRoles7dText, spendSparkline, resolveUsageProvider, usageProviderUrl, USAGE_PROVIDER_KEY, USAGE_PROVIDER_PARAM, type ProviderRow, USAGE_TABS, USAGE_TAB_KEY, USAGE_TAB_PARAM, rolesPanelSummary, resolveUsageTab, parseUsageTab, usageTabUrl, nextUsageTab, type UsageTab, costCellText, filterProfilesByKind, parseProfileKind, PROFILE_KIND_FILTERS, PROFILE_KIND_KEY, type ProfileKindFilter, profileModelLabel, profileKindLabel, mergedCoverageNote, medP90Text, readyPillText, readyTimeSummary, readyTimeTiles, autonomySummary, autonomyTiles, squadLabel, USAGE_SQUAD_KEY, usageExportMdUrl, usageUrl, validSquad, efficiencySummary, planScoreText, plansSummary, bugInboxCards, buildProfiles, buildQualityByModel, buildQualitySummary, QUALITY_MIN_N, buildRows, COHORT_METRICS, cohortValueText, deltaText, deltaTrend, dur, capEtaBeforeReset, filterInbox, formatCreditBalance, formatCreditThreshold, formatFamilySuffix, providerLabel, successText, successTooltip, floorSegments, inboxBucket, inboxCounts, inboxIdLabel, inboxFrom, inboxStatusLabel, INBOX_FILTERS, laneSummary, boxLimitStale, limitSampledText, limitTooltip, lowCostCoverage, providersWithPricingGaps, profileSummary, sortWorkflows, speedupText, tokText, usdText, foldRoles, pctText, relTime, sortProfiles, sortRows, stormText, leadLongTurnRows, laneRoleRows, burstCellText, type BurstCohorts, planStatusLabel, shortLead, usageReviewStatus, USAGE_REVIEW_INTERVALS, USAGE_REVIEW_LABELS, withUsageReview, readScopedUsage, usageStateOnError, usageStateOnReview, usageStateOnSuccess, type ScopedUsageState, workflowSummary, workIdlePct, type CreditRow, type InboxFilter, type LimitRow, type SortKey, type UsageData, type UsageReview } from "./usageHelpers";
import { useDesktopSkin, useSkin } from "./useSkin";
import { UsageMockEmpty, UsageMockView } from "./UsageMockView";
import { AngelBezel } from "./AngelBezel";
import { navigateUsageTab, isPhoneUsageOpen } from "./phoneUsageStore";
import { usePref } from "./prefs";
import { CheapPoolSection } from "./CheapPoolSection";
import type { PinHandler } from "./PinGrid";
import type { Pin } from "./pins";
import { refreshInboxCards, triageInbox, useInboxCards } from "./IdeaInbox";
import { refusalText } from "./ownerOnly.ts";
import { fetchJsonTimeout } from "./fetchTimeout";
import { isHubLaneId } from "./teams";
import { agentDisplayName } from "./identity";
import { etDateTime } from "./etTime";

// Usage dashboard for the Squads screen (docs/PLAN_USAGE_DASHBOARD.md step 4).
// Data: GET /__vibesquad/providers/usage (server/providers-catalog.mjs getUsage).

const POLL_MS = 60_000;
const MIN_GAP_MS = 10_000;
const REVIEW_POLL_MS = 5_000;
const USAGE_TIMEOUT_MS = 45_000; // a busy runtime can answer slowly; past this the panel shows an error and the next poll retries
const HIGH_REVIEW_ROUNDS = 2;
const HIGH_FIX_RATE = 0.25;

const WINDOW_LABEL: Record<string, string> = { "5h": "5h", weekly: "weekly" };

const tok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n)));
const usd = (n: number) => `$${n >= 100 ? n.toFixed(0) : n.toFixed(2)}`;
const pct = (n: number) => `${Math.round(n * 100)}%`;

type UsageReviewPostResponse = { ok?: boolean; usageReview?: UsageReview; error?: string };

/** Owner-gated write to the usage-review endpoint (interval change or Run now). Returns the parsed body. */
async function postUsageReview(body: { interval?: string; runNow?: boolean }): Promise<UsageReviewPostResponse> {
  const res = await fetch("/__vibesquad/providers/usage-review", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = (await res.json().catch(() => ({}))) as UsageReviewPostResponse;
  if (!res.ok) throw new Error(refusalText(res.status, j, true));
  return j;
}

type TriageCrtProps = {
  now: number;
  review: UsageReview | null | undefined;
  running: boolean;
  status: string;
  error: string | null;
  onInterval: (interval: string) => void;
  onRun: () => void;
};

/** CRT mail terminal: perfection / inbox triage cards and usage-review bullets with 1-click Accept / Reject. */
function TriageCrt({ now, review, running, status, error, onInterval, onRun }: TriageCrtProps) {
  const [vibe] = usePref("app.vibe");
  const plain = vibe === "boring"; // D1 copy pass: Normal mode drops the MAIL:// / [ALL] terminal flavour
  const all = useInboxCards();
  const cards = useMemo(() => bugInboxCards(all), [all]);
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { void refreshInboxCards(); }, []);
  const counts = inboxCounts(cards);
  const shown = filterInbox(cards, filter);
  const triage = async (cardId: string, next: "accepted" | "rejected") => {
    setBusy(cardId);
    setErr(null);
    try {
      await triageInbox({ action: "update", cardId, patch: { status: next } });
    } catch (e) {
      setErr(String((e as Error)?.message ?? e));
    } finally {
      setBusy(null);
    }
  };
  const failure = error ?? err;
  return (
    <section className="usage-crt" data-testid="usage-review">
      <div className="usage-crt-bar">
        <span className="usage-crt-title">{plain ? "Bug and perfection inbox" : "MAIL://BUG-AND-PERFECTION"}</span>
        {review && (
          <div className="usage-review-controls">
            <select className="usage-review-select" value={review.interval} onChange={(e) => onInterval(e.target.value)} aria-label="Usage review interval">
              {USAGE_REVIEW_INTERVALS.map((iv) => (
                <option key={iv} value={iv}>{USAGE_REVIEW_LABELS[iv]}</option>
              ))}
            </select>
            <button type="button" className="usage-review-run" onClick={onRun} disabled={running}>
              {running ? "running…" : "Run now"}
            </button>
          </div>
        )}
        {status && <span className="usage-review-status small">{status}</span>}
        <div className="usage-inbox-tabs" role="tablist" aria-label="Bug Chaser inbox filter">
          {INBOX_FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              role="tab"
              aria-selected={filter === f.key}
              className={`usage-inbox-tab${filter === f.key ? " is-active" : ""}`}
              data-filter={f.key}
              onClick={() => setFilter(f.key)}
            >
              {plain ? f.label : `[${f.label}]`} <span className="usage-inbox-count">{counts[f.key]}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="usage-bug-inbox" data-testid="usage-bug-inbox">
        {failure && <div className="usage-review-error small">{failure}</div>}
        {shown.length === 0 ? (
          <div className="usage-empty muted small">{cards.length === 0 ? "no inbox cards yet" : "nothing in this filter"}</div>
        ) : (
          <ul className="usage-inbox-list">
            {shown.map((c) => {
              const from = inboxFrom(c);
              const bucket = inboxBucket(c);
              const t = Date.parse(c.createdAt);
              return (
                <li key={c.id} className="usage-inbox-row" data-testid="usage-bug-inbox-row" data-status={bucket}>
                  <div className="usage-inbox-meta small">
                    <span>FROM <span className={`usage-inbox-src usage-inbox-src-${from.key}`}>[{from.label}]</span></span>
                    <span>· @{c.laneId || "other"}</span>
                    <span>· {inboxIdLabel(c.id)}</span>
                    {Number.isFinite(t) && <span>· {relTime(t, now)}</span>}
                    {bucket !== "queue" && <span className="usage-inbox-state">· {inboxStatusLabel(c)}</span>}
                  </div>
                  <div className="usage-inbox-text">{c.text}</div>
                  {c.summaryNote && <div className="usage-inbox-note small">{c.summaryNote}</div>}
                  {bucket === "queue" && (
                    <div className="usage-inbox-actions">
                      <button type="button" className="usage-inbox-btn usage-inbox-accept" disabled={busy === c.id} onClick={() => triage(c.id, "accepted")}>[Y] ACCEPT</button>
                      <button type="button" className="usage-inbox-btn usage-inbox-reject" disabled={busy === c.id} onClick={() => triage(c.id, "rejected")}>[N] REJECT</button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}

function ProviderPlanChip({ planType }: { planType?: string }) {
  return planType ? <span className="usage-prov-status muted" data-testid="usage-provider-plan" title="Subscription plan" role="group" aria-label={`Subscription plan: ${planType}`}>{planType}</span> : null;
}

function ProviderDetail({ onKeyDown, r, status, statusScope, why, subs, now, profiles, roleProvider7d, allIds, onClose }: { onKeyDown?: (e: React.KeyboardEvent) => void; r: ProviderRow; status: string; statusScope?: string; why: string; subs: BoxSub[]; now: number; profiles?: ProfileRow[]; roleProvider7d?: { role: string; provider: string; runs: number }[]; allIds?: string[]; onClose: () => void }) {
  const models = providerModels(profiles, r, allIds);
  const spend = spendSparkline(r.spendByDay);
  const spark = r.tokens7d && !spend?.peakCaption ? null : spend;
  const limits = sortProviderLimits(r.limits);
  const rt = r.readyTime;
  const creditLines = boxCreditLines(subs);
  const accountLines = [...boxSubCapLines(subs), ...boxPlanStatusLines(subs)];
  return (
    <section className="usage-prov-detail" id="usage-provider-detail" data-testid="usage-provider-detail" data-provider={r.id} aria-label={`${r.label} detail`} onKeyDown={onKeyDown}>
      <div className="usage-prov-detail-head">
        <h3 tabIndex={-1}>{r.label || providerLabel(r.id)}</h3>
        <ProviderPlanChip planType={r.planType} />
        <span className={`usage-prov-status is-${status.replace(" ", "-")}`}>{statusScope ? `${statusScope} ${status}` : status}</span>
        {why && <span className="small muted" data-testid="usage-provider-why">{why}</span>}
        <button type="button" className="usage-prov-close" onClick={onClose} aria-label="Close provider detail">Close</button>
      </div>
      <div className="usage-prov-detail-grid">
        <div data-testid="usage-provider-detail-limits">
          <div className="usage-panel-head">Limit windows</div>
          {limits.length === 0 ? <div className="small muted" data-testid="usage-provider-no-limits">no limit data yet</div> : (
            <ul className="usage-prov-limits">
              {limits.map((l) => {
                const reset = l.resetsAt ? Date.parse(l.resetsAt) : null;
                const eta = capEtaBeforeReset(l);
                const pool = l.pool || l.provider.includes("/");
                return (
                  <li key={`${l.provider}|${l.window}`} data-pool={pool ? "true" : undefined}>
                    <b>{WINDOW_LABEL[l.window] ?? l.window}</b>{pool && <span className="small muted"> · pool {l.pool ?? l.provider.split("/").slice(1).join("/")} (own plan pool, does not cap {r.label})</span>}
                    {" "}{100 - Math.round(Math.min(100, l.usedPct))}% left
                    <span className="small muted"> · {reset ? `resets ${relTime(reset, now)}` : "reset unknown"}{l.burnPctPerHour ? ` · burn ${l.burnPctPerHour}%/h` : ""}{eta !== null ? ` · cap ${relTime(eta, now)}` : ""}{boxLimitStale(l, now) ? ` · ${limitSampledText(l.checkedAt, now) || "age unknown"}` : ""}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <dl className="usage-prov-facts" data-testid="usage-provider-facts">
          <dt>Roles (7d)</dt><dd data-testid="usage-provider-roles7d">{providerRoles7dText(roleProvider7d, r.id)}{r.agents.live > 0 ? ` · ${r.agents.live} live` : ""}</dd>
          <dt>Models</dt><dd data-testid="usage-provider-models">{models.length ? models.map((m) => `${m.model} (${m.runs})`).join(" · ") : "—"}</dd>
          <dt>Usage</dt><dd>{providerUsageText(r.spendTodayUsd, r.tokensToday)} today · {providerUsageText(r.spend7dUsd, r.tokens7d)} / 7d · {providerUsageText(r.spendUsd, r.tokens)} in range
            {spark && <SpendSparkline spark={spark} testId="usage-provider-spark" />}
            {spark && <span className="usage-prov-spark-cap small muted" data-testid="usage-provider-spark-caption">{spark.caption}</span>}
          </dd>
          <dt>$ / unit</dt><dd>{r.costPerUnit === null ? "—" : usdText(r.costPerUnit)}</dd>
          <dt>First-try pass</dt><dd>{pctText(r.firstTryPassRate)}</dd>
          <dt>Reviews</dt><dd>{r.reviews.given} given · {r.reviews.received} received</dd>
          <dt>Failovers ({r.failovers.windowDays}d)</dt><dd>{r.failovers.in} in · {r.failovers.out} out{r.failovers.allCapped ? ` · ${r.failovers.allCapped} all-capped` : ""}</dd>
          <dt>Ready time</dt><dd>{rt && rt.count ? `${dur(rt.medianFirstResponseExclQueueMs)} median · ${dur(rt.p90FirstResponseExclQueueMs)} p90 · queued ${dur(rt.medianQueuedMs)} (${rt.count} runs)` : "—"}</dd>
          <dt>Credits</dt><dd data-testid="usage-provider-credits">{creditLines.length ? creditLines.map((c) => `${c.label}: ${c.text}`).join(" · ") : "—"}</dd>
          {accountLines.length > 0 && <><dt>Sub-accounts</dt><dd data-testid="usage-provider-subcaps">{accountLines.map((c) => <div key={c.key}>{c.text}</div>)}</dd></>}
        </dl>
      </div>
    </section>
  );
}


/** Keep reset times, ETA phrases and credit notices intact when the reading wraps. */
function NoBreak({ text }: { text: string }) {
  return <>{text.split(/((?:(?:resets (?:in )?\d+[mhd](?: \d+m)?(?: ago)?|reset unknown)(?:\u00a0\(stale\))?|hits cap (?:in \d+[mh](?: \d+m)?|~\w+)|(?:balance \S+|capped) · alerts paused))/).map((p, i) => (i % 2 ? <span key={i} style={{ whiteSpace: "nowrap" }}>{p}</span> : p))}</>;
}

function SpendSparkline({ spark, testId }: { spark: NonNullable<ReturnType<typeof spendSparkline>>; testId: string }) {
  const today = new Date().toISOString().slice(0, 10);
  return (
    <span className="usage-prov-spark" data-testid={testId} role="img" aria-label={spark.label} title={spark.label}>
      {spark.bars.map((b) => <span key={b.day} className="usage-prov-spark-bar" style={{ height: `${b.pct}%` }} data-day={b.day} data-today={b.day === today || undefined} data-cost={b.costUsd} data-tokens={b.tokens} />)}
    </span>
  );
}

function BoxBarRow({ bar, account }: { bar: BoxBar; account?: string }) {
  const win = bar.kind === "cap" ? "Limit" : WINDOW_LABEL[bar.window] ?? bar.window;
  const meter = overviewMeter(bar);
  const credit = bar.kind === "credit";
  const drainReading = bar.kind === "limit" && meter?.mode === "drain";
  const value = credit ? bar.leftText : meter?.text ?? bar.leftText;
  const resetText = credit && !bar.capped
    ? (bar.creditReference ? `alert at ${bar.creditReference}` : "")
    : bar.resetText;
  return (
    <li className="usage-pbar" data-testid="usage-pbar" data-window={bar.window} data-kind={bar.kind} data-mode={meter?.mode} data-tone={meter?.tone} data-stale={bar.stale ? "true" : undefined}>
      <span className="usage-pbar-win">{win}</span>
      {meter && (
        <div className="usage-bar" role="progressbar" aria-label={bar.creditReference ? `${win} against ${bar.creditReference} reference` : account ?? win} aria-valuenow={Math.round(meter.pct)} aria-valuemin={0} aria-valuemax={100} aria-valuetext={meter.text}>
          <div className="usage-bar-fill" style={{ width: `${meter.pct}%`, minWidth: meter.pct > 0 ? 2 : undefined }} />
        </div>
      )}
      <div className="usage-pbar-reading">
        <div className={drainReading ? "usage-pbar-drain-reading" : undefined}>
          <span className="usage-pbar-value" data-testid="usage-pbar-value">{value}</span>
          {bar.kind !== "cap" && (resetText || bar.stale) && (
            <span className="usage-pbar-reset small" title={bar.resetTitle}>
              {drainReading && <span aria-hidden="true">{"\u00a0·\u00a0"}</span>}
              <NoBreak text={bar.stale ? (resetText ? `${resetText}\u00a0(stale)` : "(stale)") : resetText} />
            </span>
          )}
        </div>
        {bar.etaText && <div className="usage-pbar-eta small"><NoBreak text={bar.etaText} /></div>}
      </div>
      {bar.kind === "cap" && <div className="usage-pbar-cap-reason usage-pbox-sub-cap small" data-testid="usage-pbox-sub-cap">{resetText}</div>}
    </li>
  );
}

/** usa-93: a billing sub-account (DeepSeek API / OpenCode Go) as an indented row with its own chip, bars and spend. */
function AccountSubRow({ sub, account }: { sub: BoxSub; account: NonNullable<BoxSub["account"]> }) {
  const slug = account.status.replace(" ", "-");
  return (
    <div className="usage-pbox-sub" data-testid="usage-pbox-sub" data-sub={sub.key} data-status={account.status}>
      <div className="usage-pbox-sub-name small" title={sub.title}>
        <div className="usage-pbox-head">
          <span>{sub.label}</span>
          <span className={`usage-prov-status is-${slug}`} data-testid="usage-pbox-sub-status">{account.status}</span>
        </div>
        {account.why && <div className="usage-pbox-why usage-pbox-sub-cap small" data-testid="usage-pbox-sub-why">{account.why}</div>}
        {account.planNote && <div className="usage-pbox-why usage-pbox-sub-plan" data-testid="usage-pbox-sub-plan" title="Flat plan: no API $ is billed; the $ on the right is what the same tokens would cost on the API">{account.planNote}</div>}
      </div>
      {sub.bars.length > 0
        ? <ul className="usage-pbars">{sub.bars.map((bar) => <BoxBarRow key={bar.key} bar={bar} account={sub.label} />)}</ul>
        : <div className="usage-pbox-none small muted" data-testid="usage-pbox-sub-nolimit" title={account.noLimitTitle}>{account.noLimitText || "no limit data yet"}</div>}
      <div className="usage-pbox-spend small" data-testid="usage-pbox-sub-spend">
        <div className="usage-pbox-spend-totals">
          <span title={account.plan ? "API-equivalent cost since 00:00 UTC on this flat-plan account (not billed)" : "Spend since 00:00 UTC on this account"}>today <b>{account.spendTodayText}</b></span>
          <span title={account.plan ? "API-equivalent cost over the last 7 days on this flat-plan account (not billed)" : "Spend over the last 7 days on this account"}>7d <b>{account.spend7dText}</b></span>
        </div>
      </div>
    </div>
  );
}

function ProviderOverviewRow({ b, onOpen }: { b: ProviderBox; onOpen: () => void }) {
  const slug = b.status.replace(" ", "-");
  const spark = spendSparkline(b.row.spendByDay);
  const why = b.subs.some((sub) => sub.bars.some((bar) => bar.kind === "credit" && bar.capped && bar.creditReference)) ? "" : b.why;
  return (
    <article className={`usage-pbox is-${slug}`} data-testid="usage-provider-box" data-provider={b.id} data-status={b.status}>
      <div className="usage-pbox-identity">
        <div className="usage-pbox-head">
          <button type="button" className="usage-pbox-name" data-testid="usage-provider-open" onClick={onOpen} title={why || `Open ${b.label} detail`}>{b.label}</button>
          {b.custom && <span className="small muted">custom</span>}
          <ProviderPlanChip planType={b.row.planType} />
          <span className={`usage-prov-status is-${slug}`} data-testid="usage-provider-status">{b.statusScope ? `${b.statusScope} ${b.status}` : b.status}</span>
          {b.subNote && <span className={`small ${b.subNote.status === "capped" ? "usage-prov-subcap" : "usage-pbar-eta"}`} data-testid="usage-provider-subnote" data-status={b.subNote.status} title={b.subNote.title}>{b.subNote.text}</span>}
        </div>
        <div className="small muted" data-testid="usage-provider-agents">{b.row.agents.live > 0 ? `live: ${b.agentsText}` : "none live"}</div>
        {why && <div className="usage-pbox-why small muted" data-testid="usage-provider-why">{why}</div>}
      </div>
      <div className="usage-pbox-body">
        {b.bars.length > 0
          ? <ul className="usage-pbars">{b.bars.map((bar) => <BoxBarRow key={bar.key} bar={bar} />)}</ul>
          : b.subs.length === 0 && <div className="usage-pbox-none small muted" data-testid="usage-provider-limit">no limit data yet</div>}
      </div>
      {b.subs.map((sub) => {
        if (sub.account) return <AccountSubRow key={sub.key} sub={sub} account={sub.account} />;
        const capOnly = sub.bars.length === 0 ? sub.capReason : undefined;
        const bars: BoxBar[] = capOnly ? [{
          key: sub.key, window: "cap", kind: "cap", leftPct: 0, leftText: "capped",
          resetText: capOnly, stale: false, capped: true, etaText: "",
        }] : sub.bars;
        return (
          <div className="usage-pbox-sub" key={sub.key} data-testid="usage-pbox-sub" data-sub={sub.key}>
            <div className="usage-pbox-sub-name small" title={sub.title}>{sub.label}{sub.capReason && !capOnly && <span className="usage-pbox-sub-cap" data-testid="usage-pbox-sub-cap"> · capped: {sub.capReason}</span>}</div>
            <ul className="usage-pbars">{bars.map((bar) => <BoxBarRow key={bar.key} bar={bar} account={capOnly ? sub.label : undefined} />)}</ul>
          </div>
        );
      })}
      <div className="usage-pbox-spend small">
        {b.apiSpendOnly && <span className="muted" data-testid="usage-provider-spend-label" title="Real API spend only: flat-plan accounts (OpenCode Go) are left out; their API-equivalent is on their own sub-row">API spend</span>}
        <div className="usage-pbox-spend-totals">
          <span data-testid="usage-provider-spend" title={b.apiSpendOnly ? "API spend since 00:00 UTC, excluding flat-plan accounts (follows the Squad filter; the limit bars do not)" : "Spend since 00:00 UTC (follows the Squad filter; the limit bars do not)"}>today <b>{b.spendTodayText}</b></span>
          <span title={b.apiSpendOnly ? "API spend over the last 7 days (UTC days), excluding flat-plan accounts" : "Spend over the last 7 days (UTC days)"}>7d <b>{b.spend7dText}</b></span>
        </div>
        {spark?.peakCaption ? <>
          <SpendSparkline spark={spark} testId="usage-overview-spark" />
          <span className="muted">{spark.peakCaption}</span>
        </> : !b.row.spend7dUsd && !b.row.tokens7d && <span className="muted">{spark?.caption ?? "no spend in 7d"}</span>}
      </div>
    </article>
  );
}

/** usa-82: always-open section inside a tab (replaces the old collapses; their stored open/closed keys are ignored). */
function Panel({ id, testid, summary, className, children }: { id: string; testid: string; summary: string; className?: string; children: ReactNode }) {
  return (
    <section id={id} className={`usage-panel${className ? ` ${className}` : ""}`} data-testid={testid}>
      <div className="usage-panel-head">{summary}</div>
      {children}
    </section>
  );
}

const COLS: { key: SortKey; label: string; num: boolean }[] = [
  { key: "lane", label: "Lane", num: false },
  { key: "tokens", label: "Tokens", num: true },
  { key: "costUsd", label: "Cost", num: true },
  { key: "turns", label: "Turns", num: true },
  { key: "avg", label: "Avg tok/turn", num: true },
  { key: "coord", label: "Coord/Exec", num: true },
  { key: "restarts", label: "Restarts", num: true },
  { key: "handoffs", label: "Handoffs", num: true },
  { key: "merged", label: "Merged", num: true },
  { key: "rounds", label: "Rev rounds/unit", num: true },
  { key: "costUnit", label: "Cost/unit", num: true },
  { key: "workPct", label: "Work %", num: true },
  { key: "cycle", label: "Cycle (unit/plan)", num: true },
  { key: "fixRate", label: "Fix rate", num: true },
];

export function useUsage(squad: string | null = null): { data: UsageData | null; error: string | null; refresh: (force?: boolean) => void; applyUsageReview: (review: UsageReview | null | undefined) => void } {
  const [state, setState] = useState<ScopedUsageState>({ squad, data: null, error: null });
  const loadRef = useRef<((force?: boolean) => void) | null>(null);
  useEffect(() => {
    let alive = true;
    let last = 0;
    let inflight = false;
    const load = async (force = false) => {
      const t = Date.now();
      if (inflight || (!force && t - last < MIN_GAP_MS)) return;
      inflight = true;
      last = t;
      try {
        const j = (await fetchJsonTimeout(usageUrl(squad), USAGE_TIMEOUT_MS)) as UsageData;
        if (alive) setState(usageStateOnSuccess(squad, j));
      } catch (e) {
        if (alive) setState((prev) => usageStateOnError(prev, squad, String((e as Error)?.message ?? e)));
      } finally {
        inflight = false;
      }
    };
    loadRef.current = load;
    void load();
    const timer = window.setInterval(() => { if (document.visibilityState !== "hidden") void load(); }, POLL_MS);
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      alive = false;
      loadRef.current = null;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [squad]);
  const refresh = useCallback((force = false) => loadRef.current?.(force), []);
  const applyUsageReview = useCallback((review: UsageReview | null | undefined) => {
    setState((prev) => usageStateOnReview(prev, squad, review));
  }, [squad]);
  const { data, error } = readScopedUsage(state, squad);
  return { data, error, refresh, applyUsageReview };
}

/** The limits alone, asked for while the full answer is not here yet (a cold server adds up every run first). */
function useLimitsWhileWaiting(waiting: boolean): UsageLimits | null {
  const [limits, setLimits] = useState<UsageLimits | null>(null);
  useEffect(() => {
    if (!waiting) return;
    let alive = true;
    const load = () => fetchJsonTimeout(USAGE_LIMITS_URL, USAGE_TIMEOUT_MS)
      .then((j) => { if (alive && Array.isArray((j as UsageLimits | null)?.providers)) setLimits(j as UsageLimits); })
      .catch(() => { /* the page says it is still reading, and why once the full answer fails */ });
    void load();
    const timer = window.setInterval(() => { if (document.visibilityState !== "hidden") void load(); }, POLL_MS);
    return () => { alive = false; window.clearInterval(timer); };
  }, [waiting]);
  return waiting ? limits : null;
}

/** C2: the Perfection angel on top opens `perfection` (the standing Workflows/audit lane); null → she shows but is not clickable. */
export type UsagePerfection = { pin: Pin | null; onOpen?: PinHandler };

/** usa-59: compact stakes / lane toggle under the burst table: each row's cell per burst bucket reads "units · 1st-try % · $/unit". */
function BurstSplit({ cohorts }: { cohorts: BurstCohorts }) {
  const [by, setBy] = useState<"off" | "stakes" | "lane">("off");
  const rows = by === "stakes" ? cohorts.byStakes : by === "lane" ? cohorts.byLane : undefined;
  if (!cohorts.byStakes?.length && !cohorts.byLane?.length) return null;
  return (
    <div data-testid="usage-burst-split">
      <div className="usage-squad-filter" role="group" aria-label="Split burst table by" style={{ margin: "8px 0" }}>
        <span className="usage-squad-label small muted">Split by:</span>
        {(["off", "stakes", "lane"] as const).map((k) => (
          <button key={k} type="button" className={`usage-squad-pill${by === k ? " is-active" : ""}`} data-testid={`usage-burst-split-${k}`} aria-pressed={by === k} onClick={() => setBy(k)}>{k === "off" ? "none" : k}</button>
        ))}
      </div>
      {rows && (
        <table className="usage-table" data-testid="usage-burst-split-table">
          <thead><tr><th>{by === "stakes" ? "Stakes" : "Lane"}</th>{cohorts.buckets.map((b) => <th key={b.key} className="num">{b.label}</th>)}</tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} data-testid="usage-burst-split-row">
                <td>{r.key} <span className="muted">({r.units})</span></td>
                {r.buckets.map((c) => (
                  <td key={c.key} className="num" data-label={c.label}>{c.units === 0 ? "—" : c.insufficient ? `n<${cohorts.minN} (${c.units})` : `${c.units} · ${burstCellText(c, c.firstTryPassRate, pctText, cohorts.minN)} · ${burstCellText(c, c.costPerUnit, usdText, cohorts.minN)}`}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function UsageDashboard({ perfection, project }: {
  perfection?: UsagePerfection;
  /** The project the shell header names; "" when it names none. Leave out where no header passes one (phone): ?team= is used. */
  project?: string;
}) {
  const skinOn = useSkin();
  const plainWords = useDesktopSkin(); // the phone shows this component too and keeps its wording
  const [mockDetailsOpen, setMockDetailsOpen] = useState<boolean>(() => {
    if (typeof location === "undefined") return false;
    try {
      const p = new URLSearchParams(location.search);
      const t = parseUsageTab(p.get(USAGE_TAB_PARAM));
      return Boolean((t && t !== "overview") || p.get(USAGE_PROVIDER_PARAM));
    } catch { return false; }
  });
  const [squad, setSquad] = useState<string | null>(() => {
    try { return localStorage.getItem(USAGE_SQUAD_KEY) || null; } catch { return null; }
  });
  const { data, error, refresh, applyUsageReview } = useUsage(squad);
  const waitingLimits = useLimitsWhileWaiting(skinOn && !data);
  const pickSquad = (next: string | null) => {
    setSquad(next);
    try { if (next) localStorage.setItem(USAGE_SQUAD_KEY, next); else localStorage.removeItem(USAGE_SQUAD_KEY); } catch { /* storage unavailable */ }
  };
  // A stored Squad the server no longer lists falls back to All Squads.
  useEffect(() => {
    if (data?.squads && squad && validSquad(squad, data.squads) === null) pickSquad(null);
  }, [data?.squads, squad]);
  const activeSquad = squad;
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "costUsd", dir: -1 });
  const [now, setNow] = useState(() => Date.now());
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  useEffect(() => { setNow(Date.now()); }, [data, waitingLimits]);
  // While a review is running, force-poll so the last/history/status update as soon as it finishes.
  useEffect(() => {
    if (!data?.usageReview?.inFlight) return;
    const t = window.setInterval(() => refresh(true), REVIEW_POLL_MS);
    return () => window.clearInterval(t);
  }, [data?.usageReview?.inFlight, refresh]);

  const changeInterval = async (interval: string) => {
    setReviewBusy(true);
    setReviewError(null);
    try {
      const j = await postUsageReview({ interval });
      applyUsageReview(j.usageReview);
      refresh(true);
    } catch (e) {
      setReviewError(String((e as Error)?.message ?? e));
    } finally {
      setReviewBusy(false);
    }
  };
  const runNow = async () => {
    setReviewBusy(true);
    setReviewError(null);
    try {
      const j = await postUsageReview({ runNow: true });
      applyUsageReview(j.usageReview);
      refresh(true);
    } catch (e) {
      setReviewError(String((e as Error)?.message ?? e));
    } finally {
      setReviewBusy(false);
    }
  };

  // Cold-start ?focus=usage (Psycho): scroll the dashboard into view once it mounts. No timers.
  useEffect(() => {
    if (takePendingUsageScroll()) document.querySelector('[data-testid="squads-dashboard"]')?.scrollIntoView?.({ block: "start" });
  }, []);

  // usa-83: nearest to cap first (no provider is named here); pool rows follow the provider rows.
  const providerRows = useMemo(() => sortProviders(data?.providers), [data]);
  const waitingBoxes = useMemo(
    () => (waitingLimits ? providerBoxes(sortProviders(waitingLimits.providers), now, waitingLimits.creditThresholdUsd) : null),
    [waitingLimits, now],
  );
  const rows = useMemo(() => (data ? sortRows(buildRows(data), sort.key, sort.dir) : []), [data, sort]);
  const [kindFilter, setKindFilter] = useState<ProfileKindFilter>(() => {
    try { return parseProfileKind(localStorage.getItem(PROFILE_KIND_KEY)); } catch { return "all"; }
  });
  const pickKind = (k: ProfileKindFilter) => {
    setKindFilter(k);
    try { localStorage.setItem(PROFILE_KIND_KEY, k); } catch { /* storage unavailable */ }
  };
  const allProfiles = useMemo(() => (data ? sortProfiles(buildProfiles(data)) : []), [data]);
  const profiles = useMemo(() => filterProfilesByKind(allProfiles, kindFilter), [allProfiles, kindFilter]);
  const workflows = useMemo(() => sortWorkflows(data?.byWorkflow), [data]);
  const qualitySummary = useMemo(() => buildQualitySummary(data?.merged?.units), [data]);
  const qualityByModel = useMemo(() => buildQualityByModel(data?.merged?.units), [data]);

  const [tab, setTab] = useState<UsageTab>(() => {
    let stored: string | null = null;
    try { stored = localStorage.getItem(USAGE_TAB_KEY); } catch { /* storage unavailable */ }
    return resolveUsageTab(typeof location === "undefined" ? "" : location.search, stored);
  });
  // The URL is the source of truth for ?usageTab= (own key: ?tab= is the App router's). A tab restored from localStorage is written into the
  // loaded entry (replace) so Back to it, and a click on Overview from it, behave like any other tab.
  useEffect(() => {
    try {
      const inUrl = parseUsageTab(new URLSearchParams(location.search).get(USAGE_TAB_PARAM));
      const want = usageTabUrl(location, tab);
      if (!inUrl && tab !== "overview" && want !== `${location.pathname}${location.search}${location.hash}`) history.replaceState(history.state ?? null, "", want);
    } catch { /* no history */ }
    const onPop = () => {
      const t = resolveUsageTab(location.search, null);
      setTab(t);
      try { localStorage.setItem(USAGE_TAB_KEY, t); } catch { /* storage unavailable */ }
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      // Leaving the desktop screen: drop our key from the project page's URL (the phone view's own close strips it).
      try { if (!isPhoneUsageOpen() && new URLSearchParams(location.search).has(USAGE_TAB_PARAM)) history.replaceState(history.state ?? null, "", usageTabUrl(location, "overview")); } catch { /* no history */ }
    };
  }, []);
  const pickTab = (next: UsageTab) => {
    if (next === tab) return;
    setTab(next);
    try { localStorage.setItem(USAGE_TAB_KEY, next); } catch { /* storage unavailable */ }
    try { navigateUsageTab(usageTabUrl(location, next)); } catch { /* no history */ }
  };
  // usa-83: selected provider. Own URL key ?usageProvider= (not ?provider=) + localStorage; same replace-on-desktop / push-on-phone pattern as the tab.
  const [provId, setProvId] = useState<string | null>(() => {
    let stored: string | null = null;
    try { stored = localStorage.getItem(USAGE_PROVIDER_KEY); } catch { /* storage unavailable */ }
    return resolveUsageProvider(typeof location === "undefined" ? "" : location.search, stored);
  });
  useEffect(() => {
    try {
      const inUrl = new URLSearchParams(location.search).has(USAGE_PROVIDER_PARAM);
      const want = usageProviderUrl(location, provId);
      if (!inUrl && provId && want !== `${location.pathname}${location.search}${location.hash}`) history.replaceState(history.state ?? null, "", want);
    } catch { /* no history */ }
    const onPop = () => { const v = resolveUsageProvider(location.search, null); setProvId(v); try { if (v) localStorage.setItem(USAGE_PROVIDER_KEY, v); else localStorage.removeItem(USAGE_PROVIDER_KEY); } catch { /* storage unavailable */ } };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      try { if (!isPhoneUsageOpen() && new URLSearchParams(location.search).has(USAGE_PROVIDER_PARAM)) history.replaceState(history.state ?? null, "", usageProviderUrl(location, null)); } catch { /* no history */ }
    };
  }, []);
  const pickProvider = (id: string | null, toTab?: UsageTab) => {
    const sameTab = !toTab || toTab === tab;
    setProvId(id);
    try { if (id) localStorage.setItem(USAGE_PROVIDER_KEY, id); else localStorage.removeItem(USAGE_PROVIDER_KEY); } catch { /* storage unavailable */ }
    let url = usageProviderUrl(location, id);
    if (!sameTab) {
      setTab(toTab);
      try { localStorage.setItem(USAGE_TAB_KEY, toTab); } catch { /* storage unavailable */ }
      url = usageTabUrl(new URL(url, location.href), toTab);
    }
    try { navigateUsageTab(url, sameTab); } catch { /* no history */ } // same-tab swap/close replaces; only a tab change pushes
    if (id && !sameTab) requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector<HTMLElement>("#usage-provider-detail h3")?.focus()));
    // usa-84 n1: closing returns focus to what opened it (the table row's name button, else the strip row)
    if (!id && provId) {
      const q = (id0: string) => { const e = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(id0) : id0.replace(/["\\]/g, ""); return document.querySelector<HTMLElement>(`[data-testid="usage-provider-row"][data-provider="${e}"] .usage-prov-pick`) ?? document.querySelector<HTMLElement>(`[data-testid="usage-provider-box"][data-provider="${e}"] [data-testid="usage-provider-open"]`); };
      requestAnimationFrame(() => requestAnimationFrame(() => q(provId)?.focus()));
    }
  };
  const [foLogAll, setFoLogAll] = useState(false);
  const [mxAll, setMxAll] = useState(false);
  const tabsRef = useRef<HTMLDivElement>(null);
  // usa-82 r2: the sticky bar means "scroll, then switch tab" is the normal path; a new tab must open at its top, right under the stuck bar.
  const shownTab = useRef(tab);
  useLayoutEffect(() => {
    if (shownTab.current === tab) return; // first paint / restore: leave the scroll alone
    shownTab.current = tab;
    const bar = tabsRef.current;
    const panel = bar?.parentElement?.querySelector<HTMLElement>(".usage-tabpanel");
    let sc: HTMLElement | null = bar?.parentElement ?? null;
    while (sc && !/(auto|scroll)/.test(getComputedStyle(sc).overflowY)) sc = sc.parentElement;
    if (!bar || !panel || !sc) return;
    const cs = getComputedStyle(sc);
    const stuckBottom = (parseFloat(cs.paddingTop) || 0) + (parseFloat(getComputedStyle(bar).top) || 0) + bar.offsetHeight; // bar bottom inside the scrollport when stuck
    const panelTop = panel.getBoundingClientRect().top - sc.getBoundingClientRect().top - sc.clientTop + sc.scrollTop; // content coordinate
    const want = Math.max(0, panelTop - stuckBottom);
    if (sc.scrollTop > want) sc.scrollTo({ top: want, behavior: "auto" }); // instant: reduced-motion safe, and the content swapped anyway
  }, [tab]);
  const [tabsEnd, setTabsEnd] = useState(true);
  const measureTabs = useCallback(() => {
    const el = tabsRef.current;
    if (el) setTabsEnd(el.scrollLeft + el.clientWidth >= el.scrollWidth - 2);
  }, []);
  useEffect(() => { measureTabs(); window.addEventListener("resize", measureTabs); return () => window.removeEventListener("resize", measureTabs); }, [measureTabs, data]);
  const onTabKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const next = nextUsageTab(tab, e.key);
    if (!next) return;
    e.preventDefault();
    pickTab(next);
    requestAnimationFrame(() => document.getElementById(`usage-tab-${next}`)?.focus());
  };

  const review = data?.usageReview;
  const running = Boolean(review?.inFlight) || reviewBusy;
  const reviewStatus = usageReviewStatus(review, now);

  if (!data && skinOn) return <UsageMockEmpty error={error} boxes={waitingBoxes} now={now} onRetry={() => refresh(true)} />;
  if (!data) {
    return (
      <div className="squads-dashboard" data-testid="squads-dashboard">
        <AngelBezel pin={perfection?.pin ?? null} onOpen={perfection?.onOpen} />
        <TriageCrt now={now} review={review} running={running} status={reviewStatus} error={reviewError} onInterval={changeInterval} onRun={runNow} />
        <div className="muted small">{error ? `Usage unavailable: ${error}` : "Loading usage…"}</div>
      </div>
    );
  }
  const stale = (data.squad ?? null) !== activeSquad; // scope switch in flight: keep the old numbers visible but dimmed
  const flagged = data.loops?.flagged ?? [];
  const stormAll = (data.spawnStorms ?? []).filter((s) => s.kind !== "fan-out");
  const stormView = stormsRecent(stormAll, now);
  const storms = stormView.sorted;
  const fanOut = data.spawnFanOut ?? [];
  const leadLongRows = leadLongTurnRows(data.leadLongTurns, activeSquad);
  const laneRoleTile = laneRoleRows(data.leadLongTurns, activeSquad);
  const roles = foldRoles(data.byRole ?? []);
  const roleTotal = roles.reduce((s, r) => s + r.inputTokens + r.outputTokens, 0);
  const click = (key: SortKey) => setSort((s) => (s.key === key ? { key, dir: (s.dir * -1) as 1 | -1 } : { key, dir: key === "lane" ? 1 : -1 }));

  const creditThreshold = typeof data?.creditThresholdUsd === "number" ? data.creditThresholdUsd : 10;
  const boxes = providerBoxes(providerRows, now, creditThreshold);
  const secLimits = (
    <div className="usage-limits" data-testid="usage-limits">
      {activeSquad && boxes.length > 0 && <div className="usage-limits-caption small muted" data-testid="usage-limits-squad">usage for squad {squadLabel(activeSquad)} (limit bars are global)</div>}
      {boxes.length === 0
        ? <div className="usage-empty muted small" data-testid="usage-providers-empty">no provider data yet</div>
        : boxes.map((b) => <ProviderOverviewRow key={b.id} b={b} onOpen={() => pickProvider(b.id, "providers")} />)}
    </div>
  );
  const selProv = providerRows.find((r) => r.id === provId) ?? null;
  const selBox = boxes.find((b) => b.id === selProv?.id) ?? null;
  // Escape in the table/detail closes the open detail (and keeps the global Escape handler from leaving the screen)
  const onProvEsc = (e: React.KeyboardEvent) => { if (e.key === "Escape" && provId) { e.stopPropagation(); e.nativeEvent.stopImmediatePropagation?.(); pickProvider(null); } };
  const secProviders = (
    <>
      <section data-testid="usage-providers-table-wrap" onKeyDown={onProvEsc}>
        {providerRows.length === 0 ? <div className="usage-empty muted small" data-testid="usage-providers-empty">no provider data yet</div> : (
          <div className="usage-table-wrap usage-prov-wrap">
            <table className="usage-table usage-prov-table" data-testid="usage-providers-table">
              <thead><tr><th className="usage-prov-name-cell">Provider</th><th>Status</th><th>Nearest limit</th><th className="num usage-prov-opt">Live</th><th className="num">Today</th><th className="num usage-prov-opt">7d</th><th className="num">$/unit</th><th className="num usage-prov-opt">First-try</th></tr></thead>
              <tbody>
                {boxes.map((b) => { const r = b.row; return (
                  <tr key={r.id} className={`usage-prov-tr${r.id === provId ? " is-selected" : ""}`} data-testid="usage-provider-row" data-provider={r.id} data-status={b.status} onClick={() => pickProvider(r.id === provId ? null : r.id)}>
                    <td className="usage-prov-name-cell">
                      <button type="button" className="usage-prov-pick" aria-pressed={r.id === provId} aria-controls="usage-provider-detail" onClick={(e) => { e.stopPropagation(); pickProvider(r.id === provId ? null : r.id); }}>{r.label || providerLabel(r.id)}</button>
                      {r.custom && <span className="small muted"> custom</span>}
                      <ProviderPlanChip planType={r.planType} />
                    </td>
                    <td><span className={`usage-prov-status is-${b.status.replace(" ", "-")}`}>{b.statusScope ? `${b.statusScope} ${b.status}` : b.status}</span>{b.why && <div className="usage-prov-why small muted">{b.why}</div>}{boxSubCapLines(b.subs).map((c) => <div key={c.key} className="usage-prov-why usage-prov-subcap small" data-testid="usage-provider-row-subcap">{c.text}</div>)}{boxPlanStatusLines(b.subs).map((line) => <div key={line.key} className="small" data-testid="usage-provider-row-plan-status">{line.text}</div>)}</td>
                    <td className="usage-prov-limit-cell">{providerLimitText(r, now)}</td>
                    <td className="num usage-prov-opt">{r.agents.live}</td>
                    <td className="num">{b.spendTodayText}</td>
                    <td className="num usage-prov-opt">{b.spend7dText}</td>
                    <td className="num">{r.costPerUnit === null ? "—" : usdText(r.costPerUnit)}</td>
                    <td className="num usage-prov-opt">{pctText(r.firstTryPassRate)}</td>
                  </tr>
                ); })}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {selProv ? <ProviderDetail onKeyDown={onProvEsc} r={selProv} status={selBox?.status ?? selProv.status} statusScope={selBox?.statusScope} why={selBox?.why ?? ""} subs={selBox?.subs ?? []} now={now} profiles={data.byProfile} roleProvider7d={data.routing?.roleProvider7d} allIds={providerRows.map((p) => p.id)} onClose={() => pickProvider(null)} /> : providerRows.length > 0 && <div className="usage-empty muted small" data-testid="usage-provider-hint">Pick a provider to see its limit windows, roles, models and routing.</div>}
    </>
  );
  const routing = data.routing;
  const grid = roleProviderGrid(routing?.roleProvider7d);
  const foLog = failoverLogRows(routing?.failovers, foLogAll);
  const foTotal = routing?.failovers?.length ?? 0;
  const foSeams = foLogAll ? failoverSeams(foLog.rows, routing?.failoverTotals) : [];
  const has7d = !!routing?.reviewMatrix7d;
  const mx7d = has7d && !mxAll; // 7d by default (matches the grid); older servers only send the range matrix
  const matrix = reviewMatrixModel(mx7d ? routing?.reviewMatrix7d : routing?.reviewMatrix);
  const mxWindow = mx7d ? "last 7 days" : has7d ? "all time" : "selected range";
  const provName = (id: string) => providerLabel(id, data.providers);
  const secRouting = (
    <>
      <section className="usage-panel usage-routing-sec" data-testid="usage-routing-grid" aria-labelledby="usage-routing-grid-h">
        <div className="usage-panel-head" id="usage-routing-grid-h">Who did which job · last 7 days</div>
        {!grid ? (
          <div className="usage-empty muted small" data-testid="usage-routing-grid-empty">{routing?.roleProvider7d ? "No agent runs started in the last 7 days, so no role has been given to any provider yet." : "This server did not send routing data (older runtime). Restart VibeSquad to see who did which job."}</div>
        ) : (
          <div className="usage-table-wrap usage-routing-wrap">
            <table className="usage-table usage-routing-table" data-testid="usage-routing-grid-table">
              <caption className="usage-sr">Runs per role and provider in the last 7 days; each cell also shows cost and turns</caption>
              <thead><tr><th scope="col" className="usage-routing-corner">Role</th>{grid.providers.map((p) => <th scope="col" className="num" key={p} data-provider={p}>{provName(p)}</th>)}<th scope="col" className="num">All</th></tr></thead>
              <tbody>
                {grid.rows.map((row) => (
                  <tr key={row.role} data-testid="usage-routing-grid-row" data-role={row.role}>
                    <th scope="row">{row.role}</th>
                    {grid.providers.map((p) => {
                      const c = row.cells[p];
                      return c ? (
                        <td className="num usage-routing-cell" key={p} data-provider={p} data-runs={c.runs} title={`${provName(p)} · ${row.role}: ${c.runs} runs · ${gridCellDetail(c)}`}>
                          <b>{c.runs}</b><span className="usage-routing-sub small muted">{gridCellDetail(c)}</span>
                        </td>
                      ) : <td className="num usage-routing-cell is-none" key={p} data-provider={p} aria-label="no runs"><span className="muted">–</span></td>;
                    })}
                    <td className="num"><b>{row.total}</b></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <CheapPoolSection cp={data.cheapPool} />
      <section className="usage-panel usage-routing-sec" data-testid="usage-routing-failovers" aria-labelledby="usage-routing-fo-h">
        <div className="usage-panel-head" id="usage-routing-fo-h">Switches to another provider{foTotal > 0 && <span className="small muted" data-testid="usage-routing-failover-head"> · {failoverHeaderText(foTotal, routing?.failoverTotals, foLog.rows.length)}</span>}</div>
        {foTotal > 0 && routing?.failoverTotals && routing.failoverTotals.byMove.length > 0 && <div className="small muted usage-fo-summary" data-testid="usage-routing-failover-summary">{failoverSummaryText(routing.failoverTotals, provName)}</div>}
        {shadowSummaryText(routing?.shadowMismatch) && <div className="small muted usage-fo-shadow" data-testid="usage-routing-shadow">{shadowSummaryText(routing?.shadowMismatch)}</div>}
        {foTotal === 0 ? (
          <div className="usage-empty muted small" data-testid="usage-routing-failovers-empty">{routing?.failovers ? "No switches in the last 7 days. Every job got its first-choice provider." : "This server did not send the list of switches (older runtime). Restart VibeSquad to see it."}</div>
        ) : (
          <>
            <ol className="usage-fo-list" data-testid="usage-routing-failover-list">
              {foLog.rows.map((f, i) => {
                const t = Date.parse(f.at);
                return (
                  <Fragment key={`${f.agentId ?? ""}|${f.at}|${i}`}>
                  {foSeams.filter((sm) => sm.index === i).map((sm) => <li key={sm.why} className="usage-fo-seam small muted" data-testid="usage-routing-failover-seam" data-why={sm.why} aria-label={`Older ${FAILOVER_WHY_LABEL[sm.why] ?? sm.why} rows are not in this log`}>Older from here: {sm.missing} {FAILOVER_WHY_LABEL[sm.why] ?? sm.why} not loaded</li>)}
                  <li className="usage-fo-row" data-testid="usage-routing-failover-row" data-why={f.why}>
                    <time className="usage-fo-time small muted" dateTime={f.at} title={Number.isFinite(t) ? etDateTime(t) : undefined}>{Number.isFinite(t) ? relTime(t, now) : f.at}</time>
                    <span className="usage-fo-role">{f.role}{f.lane ? <span className="muted small"> @{f.lane}</span> : null}</span>
                    <span className="usage-fo-move">{failoverMoveText(f, provName)}</span>
                    <span className={`usage-fo-why is-${f.why}`}>{FAILOVER_WHY_LABEL[f.why] ?? f.why}</span>
                  </li>
                  </Fragment>
                );
              })}
            </ol>
            {(foLog.hidden > 0 || foLogAll) && foTotal > 20 && (
              <button type="button" className="usage-routing-more" data-testid="usage-routing-failover-more" aria-expanded={foLogAll} onClick={() => setFoLogAll((v) => !v)}>
                {foLogAll ? "Show newest 20 only" : `Show ${foLog.hidden} older`}
              </button>
            )}
          </>
        )}
      </section>
      <section className="usage-panel usage-routing-sec" data-testid="usage-routing-matrix" aria-labelledby="usage-routing-mx-h">
        <div className="usage-panel-head" id="usage-routing-mx-h">Who wrote it and who reviewed it<span className="small muted" data-testid="usage-routing-matrix-window"> · {mxWindow}</span>{matrix && <span className="small muted"> · {plainWords ? `${matrix.total} ${matrix.total === 1 ? "piece" : "pieces"} of work reviewed` : `${matrix.total} reviewed unit${matrix.total === 1 ? "" : "s"}`}{matrix.selfPct !== null ? ` · ${pctText(matrix.selfPct)} ${plainWords ? "reviewed by the same AI family that wrote it" : "self-review"}` : ""}{matrix.unknownReviewer > 0 ? ` · ${matrix.unknownReviewer} reviewer unknown` : ""}</span>}</div>
        {has7d && (
          <button type="button" className="usage-routing-more" data-testid="usage-routing-matrix-window-toggle" aria-pressed={mxAll} onClick={() => setMxAll((v) => !v)}>{mxAll ? "Show last 7 days" : "Show all time"}</button>
        )}
        {!matrix ? (
          <div className="usage-empty muted small" data-testid="usage-routing-matrix-empty">{routing?.reviewMatrix ? `Nothing reviewed and finished in the ${mxWindow}, so there is nothing to show yet.` : "This server did not send who reviewed what (older runtime). Restart VibeSquad to see it."}</div>
        ) : (
          <div className="usage-table-wrap usage-routing-wrap">
            <table className="usage-table usage-routing-table" data-testid="usage-routing-matrix-table">
              <caption className="usage-sr">{plainWords
                ? "Finished pieces of work by the AI family that wrote them (rows) and the AI family that reviewed them (columns). Cells marked same AI were written and reviewed by one family. Unknown means no run was found for that side."
                : "Merged units by the family that wrote them (rows) and the family that reviewed them (columns). Cells where both are the same known family are self-review. Unknown means no run was found for that side."}</caption>
              <thead><tr><th scope="col">Written by ↓ / reviewed by →</th>{matrix.reviewers.map((r) => <th scope="col" className="num" key={r} data-family={r} title={r === "unknown" ? "No reviewer run found for this unit" : undefined}>{familyLabel(r, data.providers)}</th>)}</tr></thead>
              <tbody>
                {matrix.writers.map((w) => (
                  <tr key={w} data-writer={w}>
                    <th scope="row" title={w === "unknown" ? "No implementer run found for this unit" : undefined}>{familyLabel(w, data.providers).split("/").flatMap((part, i) => i ? [<wbr key={i} />, "/" + part] : [part])}</th>
                    {matrix.reviewers.map((r) => {
                      const n = matrix.cell(w, r);
                      const self = w === r && n > 0 && w !== "unknown";
                      return (
                        <td key={r} className={`num usage-matrix-cell${self ? " is-self" : n === 0 ? " is-none" : ""}`} data-writer={w} data-reviewer={r} data-self={self ? "true" : undefined} data-n={n}>
                          {n === 0 ? <span className="muted">–</span> : <b>{n}</b>}{self && <span className="usage-matrix-self small"> {plainWords ? "same AI" : "self-review"}</span>}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {matrix && <div className="usage-matrix-legend small muted" data-testid="usage-routing-matrix-legend">{plainWords ? "Outlined cell = the same AI family wrote and reviewed the work." : "Outlined cell = self-review (same known family wrote and reviewed)."} Unknown = no run found for that side.</div>}
      </section>
    </>
  );
  const secAutonomy = (
    <>
      {data.autonomy && (
        <Panel id="autonomy" testid="usage-autonomy-collapse" summary={autonomySummary(data.autonomy, activeSquad)}>
        <section className="usage-autonomy" data-testid="usage-autonomy-strip">
          <div className="usage-cohort-tiles">
            {autonomyTiles(data.autonomy).map((t) => (
              <div className="usage-cohort-tile usage-autonomy-tile" key={t.key} data-metric={t.key}>
                <div className="usage-cohort-label small">{t.label}</div>
                <div className="usage-cohort-value">{t.value}</div>
                <div className="small muted">{t.sub}</div>
              </div>
            ))}
          </div>
          {!activeSquad && data.autonomy.bySquad.length > 0 && (
            <div className="usage-table-wrap">
              <table className="usage-table" data-testid="usage-squad-table">
                <thead>
                  <tr>
                    <th>Squad</th>
                    <th className="num">Merged</th>
                    <th className="num">Touches</th>
                    <th className="num">Units/touch</th>
                    <th className="num">Best streak</th>
                    <th className="num">Stalls</th>
                    <th className="num">Median unblock</th>
                    <th className="num">1st-try PASS</th>
                    <th className="num">Cost/unit</th>
                  </tr>
                </thead>
                <tbody>
                  {data.autonomy.bySquad.map((r) => (
                    <tr key={r.squad} data-squad={r.squad}>
                      <td>{squadLabel(r.squad)}</td>
                      <td className="num">{r.mergedUnits}{(() => { const n = mergedCoverageNote(r); return n ? <span className="usage-incov small muted" title={n.title}> {n.text}</span> : null; })()}</td>
                      <td className="num">{r.ownerTouches}</td>
                      <td className="num">{r.unitsPerOwnerTouch === null ? "–" : r.unitsPerOwnerTouch.toFixed(1)}</td>
                      <td className="num">{r.longestUnassistedStreak}</td>
                      <td className="num">{r.stalls}</td>
                      <td className="num">{dur(r.medianUnblockMs)}</td>
                      <td className="num">{pctText(r.firstTryPassRate)}</td>
                      <td className="num">{r.costPerUnit === null ? "–" : usd(r.costPerUnit)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
        </Panel>
      )}
    </>
  );
  const secPlans = (
    <>
      <Panel id="plans" testid="usage-plans" summary={plansSummary(data.planScores)}>
        <section className="usage-plans" data-testid="usage-plans-body">
          {data.planScores && data.planScores.byLane.length > 0 ? (
            <div className="usage-table-wrap">
              <table className="usage-table" data-testid="usage-plans-table">
                <thead><tr><th>Lane</th><th className="num">Started</th><th className="num">Done</th><th className="num">Open</th><th className="num">Stale</th><th className="num">Score</th><th className="num">Median cycle</th></tr></thead>
                <tbody>
                  {data.planScores.byLane.map((r) => (
                    <tr key={`${r.squad ?? ""}|${r.lane}`} data-testid="usage-plans-row" data-lane={r.lane}>
                      <td>{r.lane}</td>
                      <td className="num">{r.started}</td>
                      <td className="num">{r.done}</td>
                      <td className="num">{r.open}</td>
                      <td className="num">{r.stale}</td>
                      <td className="num" data-testid="usage-plans-score">{planScoreText(r, data.planScores!.minN)}</td>
                      <td className="num">{r.medianCycleMs === null ? "—" : dur(r.medianCycleMs)}</td>
                    </tr>
                  ))}
                  <tr data-testid="usage-plans-pooled">
                    <td>All lanes</td>
                    <td className="num">{data.planScores.pooled.started}</td>
                    <td className="num">{data.planScores.pooled.done}</td>
                    <td className="num">{data.planScores.pooled.open}</td>
                    <td className="num">{data.planScores.pooled.stale}</td>
                    <td className="num">{planScoreText(data.planScores.pooled, data.planScores.minN)}</td>
                    <td className="num">{data.planScores.pooled.medianCycleMs === null ? "—" : dur(data.planScores.pooled.medianCycleMs)}</td>
                  </tr>
                </tbody>
              </table>
              {data.planScores.byLead.length > 0 && (
                <div className="small muted" data-testid="usage-plans-leads">
                  Per lead: {data.planScores.byLead.map((l) => `${l.lane ?? "?"} ${l.lead.slice(-6)} ${l.done}/${l.started}`).join(" · ")}
                </div>
              )}
              <div className="small muted">Score = done / started over plans started more than 3 days ago. Open for 7+ days is stale.</div>
            </div>
          ) : (
            <div className="usage-empty muted small" data-testid="usage-plans-empty">no plan-tagged handoffs yet — appears after the next `vs log handoff --plan`</div>
          )}
        </section>
      </Panel>
    </>
  );
  const secPlanRows = (
    <>
      {data.planScores?.plans && data.planScores.plans.length > 0 && (
        <Panel id="plan-rows" testid="usage-plan-rows-panel" summary="Plan drilldown">
                <div className="usage-plan-rows" data-testid="usage-plan-rows">
                  <div className="usage-plan-grid usage-plan-head small muted">
                    <span>Plan</span><span>Status</span><span>Lane</span><span>Lead</span><span className="num">Started</span><span className="num">Cycle</span>
                  </div>
                  {data.planScores.plans.map((p) => (
                    <details key={`${p.path}|${p.startedAt}`} className="usage-plan-details" data-testid="usage-plan-row" data-status={p.status}>
                      <summary className="usage-plan-grid usage-plan-summary">
                        <span className="usage-plan-name" title={p.path}>{p.path.split("/").pop()}</span>
                        <span className={`usage-plan-status is-${p.status}`}>{planStatusLabel(p.status)}</span>
                        <span className="muted">{p.lane ?? "?"}</span>
                        <span className="muted">{shortLead(p.currentLead)}</span>
                        <span className="num muted">{relTime(p.startedAt, Date.now())}</span>
                        <span className="num muted">{p.cycleMs === null ? "—" : dur(p.cycleMs)}</span>
                      </summary>
                      <dl className="usage-plan-detail small" data-testid="usage-plan-detail">
                        <dt>Path</dt><dd><a className="usage-plan-path" href={`#${encodeURI(p.path)}`} data-testid="usage-plan-path">{p.path}</a></dd>
                        <dt>Team</dt><dd>{p.team ?? "—"}</dd>
                        <dt>Buddy</dt><dd>{shortLead(p.buddy)}</dd>
                        <dt>Current lead</dt><dd>{shortLead(p.currentLead)}</dd>
                        <dt>Started</dt><dd>{etDateTime(p.startedAt)}</dd>
                        <dt>Done</dt><dd>{p.doneAt === null ? "—" : etDateTime(p.doneAt)}</dd>
                      </dl>
                    </details>
                  ))}
                </div>
        </Panel>
      )}
    </>
  );
  const secReady = (
    <>
      <Panel id="ready-time" testid="usage-ready-time" summary={readyTimeSummary(data.readyTime, data.compaction)}>
        <section className="usage-ready" data-testid="usage-ready-time-body">
          <div className="usage-ready-pill small" data-testid="usage-ready-pill" title="VS Runner spawn vs the old Paseo spawn (median)">{readyPillText(data.readyTime)}</div>
          <div className="usage-cohort-tiles">
            {readyTimeTiles(data.readyTime, data.compaction).map((t) => (
              <div className="usage-cohort-tile usage-ready-tile" key={t.key} data-metric={t.key}>
                <div className="usage-cohort-label small">{t.label}</div>
                <div className="usage-cohort-value">{t.value}</div>
                <div className="small muted">{t.sub}</div>
                {t.sub2 && <div className="small muted" data-testid="usage-compaction-ok">{t.sub2}</div>}
              </div>
            ))}
          </div>
          {data.readyTime && data.readyTime.byProvider.length > 0 ? (
            <div className="usage-table-wrap">
              <table className="usage-table" data-testid="usage-ready-table">
                <thead>
                  <tr>
                    <th>Provider</th>
                    <th className="num">Runs</th>
                    <th className="num">1st Resp (excl Q) med / p90</th>
                    <th className="num">1st Resp (incl Q) med / p90</th>
                    <th className="num">1st Text (excl Q) med / p90</th>
                    <th className="num">Queue wait med / p90</th>
                  </tr>
                </thead>
                <tbody>
                  {data.readyTime.byProvider.map((g) => (
                    <tr key={g.provider} data-provider={g.provider}>
                      <td>{providerLabel(g.provider, data?.providers)}</td>
                      <td className="num">{g.count}</td>
                      <td className="num">{medP90Text(g.medianFirstResponseExclQueueMs, g.p90FirstResponseExclQueueMs)}</td>
                      <td className="num">{medP90Text(g.medianFirstResponseMs, g.p90FirstResponseMs)}</td>
                      <td className="num">{medP90Text(g.medianReadyExclQueueMs, g.p90ReadyExclQueueMs)}</td>
                      <td className="num">{medP90Text(g.medianQueuedMs, g.p90QueuedMs)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="usage-empty muted small" data-testid="usage-ready-empty">no ready-time data yet — appears after the next run starts</div>
          )}
        </section>
      </Panel>
    </>
  );
  const secRoles = (
    <Panel id="roles" testid="usage-roles-collapse" summary={rolesPanelSummary(data.coordination?.coordinationShare)}>
      <div className="usage-split">
        <div className="usage-roles" data-testid="usage-roles">
          <div className="usage-sub">Role split</div>
          {roles.map((r) => {
            const t = r.inputTokens + r.outputTokens;
            return (
              <div className="usage-role" key={r.role} data-role={r.role}>
                <span className="usage-role-name">{r.role || "unknown"}</span>
                <div className="usage-bar usage-bar-thin"><div className="usage-bar-fill" style={{ width: `${roleTotal ? (t / roleTotal) * 100 : 0}%` }} /></div>
                <span className="small">{tok(t)} · {usd(r.costUsd)} · {r.turns}t · {tok(r.avgTokensPerTurn)}/t</span>
              </div>
            );
          })}
          {data.coordination && (
            <div className="small muted usage-coord">coordination {pct(data.coordination.coordinationShare)} vs execution {pct(1 - data.coordination.coordinationShare)} of tokens</div>
          )}
        </div>
      </div>
    </Panel>
  );
  const secLoops = (
    <Panel id="loops" testid="usage-loops-collapse" summary="Loop flags &amp; spawn storms">
      <div className="usage-split">
        <div className="usage-loops" data-testid="usage-loops">
          <div className="usage-sub">Loop flags {flagged.length > 0 && <span className="usage-flag">{flagged.length}</span>}</div>
          {flagged.length === 0 ? (
            <div className="small muted">none (&gt;{data.loops?.threshold ?? "?"} turns with no PASS)</div>
          ) : (
            flagged.slice(0, 5).map((f) => (
              <div className="usage-loop small" key={f.agentId} title={agentDisplayName({ id: f.agentId, title: f.title, labels: { role: f.role, lane: f.lane } }, { isHubLaneId })}>
                <span className="usage-flag">loop</span> {f.lane} · {f.role} · {f.turns} turns
              </div>
            ))
          )}
        </div>
        {data.spawnStorms && (
          <div className="usage-storms" data-testid="usage-storms">
            <div className="usage-sub">
              Spawn storms {stormView.recent > 0 && <span className="usage-flag usage-flag-storm" data-testid="usage-storms-badge">{stormView.recent}</span>}{stormView.recent > 0 && <span className="small muted"> in 7d</span>}{stormView.older > 0 && stormView.recent > 0 && <span className="small muted"> · {stormView.older} older</span>}
              {fanOut.length > 0 && <span className="small muted"> · {fanOut.length} fan-out</span>}
            </div>
            {storms.length === 0 ? (
              <div className="small muted" data-testid="usage-storms-none">none (&lt;3 failed spawns or zero-turn exits per window)</div>
            ) : stormView.recent === 0 ? (
              <div className="small muted" data-testid="usage-storms-none">none in 7d ({stormView.older} older, last {etDateTime(Date.parse(storms[0].lastAt)).slice(0, 10)})</div>
            ) : (
              storms.slice(0, 5).map((s, i) => (
                <div className="usage-loop small" key={`${s.lane}|${s.role}|${i}`} title={`${s.firstAt} → ${s.lastAt}`}>
                  <span className="usage-flag usage-flag-storm">storm</span> {stormText(s)} <span className="muted" data-testid="usage-storm-when">· {Number.isFinite(Date.parse(s.lastAt)) ? `${etDateTime(Date.parse(s.lastAt)).slice(0, 10)} (${relTime(Date.parse(s.lastAt), now)})` : s.lastAt}</span>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </Panel>
  );
  const secLanes = (
    <>
      <Panel id="lanes" testid="usage-lane-collapse" summary={laneSummary(rows)}>
      <div className="usage-table-wrap">
        <table className="usage-table" data-testid="usage-lane-table">
          <thead>
            <tr>
              {COLS.map((c) => (
                <th key={c.key} className={c.num ? "num" : ""} aria-sort={sort.key === c.key ? (sort.dir === 1 ? "ascending" : "descending") : "none"}>
                  <button type="button" className="usage-th" onClick={() => click(c.key)}>
                    {c.label}{sort.key === c.key ? (sort.dir === 1 ? " ▲" : " ▼") : ""}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr><td colSpan={COLS.length} className="muted small">no lane usage recorded yet</td></tr>
            )}
            {rows.map((r) => (
              <tr key={r.lane} data-lane={r.lane} className={r.looped ? "usage-row-loop" : ""}>
                <td>{r.lane}{r.looped > 0 && <span className="usage-flag" title="agent over the turn threshold with no PASS">loop</span>}</td>
                <td className="num">{tok(r.tokens)}</td>
                <td className="num">{usd(r.costUsd)}</td>
                <td className="num">{r.turns}</td>
                <td className="num">{tok(r.avg)}</td>
                <td className="num">{pct(r.coord)}/{pct(1 - r.coord)}</td>
                <td className="num">{r.restarts}</td>
                <td className="num">{r.handoffs}</td>
                <td className="num">{r.merged || "–"}</td>
                <td className={`num${r.rounds !== null && r.rounds >= HIGH_REVIEW_ROUNDS ? " usage-high" : ""}`}>{r.rounds === null ? "–" : r.rounds.toFixed(1)}</td>
                <td className="num">{r.costUnit === null ? "–" : usd(r.costUnit)}</td>
                <td className="num">{pctText(r.workPct)}</td>
                <td className="num">{r.unitCycleMs === null && r.planCycleMs === null ? "–" : `${dur(r.unitCycleMs)} / ${dur(r.planCycleMs)}`}</td>
                <td className={`num${r.fixRate !== null && r.fixRate >= HIGH_FIX_RATE ? " usage-high" : ""}`}>{pctText(r.fixRate)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      </Panel>
    </>
  );
  const secProfiles = (
    <>
      {data.byProfile && (
        <Panel id="profiles" testid="usage-profile-collapse" className="usage-profiles" summary={profileSummary(allProfiles)}>
          <div className="usage-kind-filter" role="group" aria-label="Profile kind filter" data-testid="usage-profile-kind-filter">
            {PROFILE_KIND_FILTERS.map((f) => (
              <button
                key={f.key}
                type="button"
                aria-pressed={kindFilter === f.key}
                className={`usage-squad-pill${kindFilter === f.key ? " is-active" : ""}`}
                data-filter={f.key}
                onClick={() => pickKind(f.key)}
              >
                {f.label}
              </button>
            ))}
          </div>
          {profiles.length === 0 ? (
            <div className="small muted">{allProfiles.length === 0 ? "no profile data yet" : "no profiles of this kind"}</div>
          ) : (
            <div className="usage-table-wrap">
              <table className="usage-table" data-testid="usage-profile-table">
                <thead>
                  <tr>
                    <th title="Model x Stakes x Kind (v0.4); legacy profile name on older data">Model</th>
                    <th>Stakes</th>
                    <th>Kind</th>
                    <th>Provider</th>
                    <th className="num">Runs</th>
                    <th className="num">Turns/run</th>
                    <th className="num" title="Role-specific success: implementer first-try review PASS, reviewer PASS verdicts; — when the role leaves no log signal">Success</th>
                    <th className="num">Merged</th>
                    <th className="num">Rev/unit</th>
                    <th className="num">Cost/unit</th>
                    <th className="num">Fix rate</th>
                    <th className="num">Work/Idle</th>
                  </tr>
                </thead>
                <tbody>
                  {profiles.map((p) => (
                    <tr key={p.key} data-profile={p.profile} data-role={p.role} data-model={p.model ?? undefined} data-stakes={p.stakes ?? undefined} data-kind={p.jobKind ?? undefined}>
                      <td>
                        {profileModelLabel(p)}
                        {formatFamilySuffix(p.byFamily) && <span className="small muted" title="Per quota family; $/unit (implementerCostUsd) includes implementer runs whose unit never merged, so it is an upper bound"> ({formatFamilySuffix(p.byFamily)})</span>}
                      </td>
                      <td>{p.stakes ? <span className="usage-stakes" data-stakes={p.stakes}>{p.stakes}</span> : <span className="muted">–</span>}</td>
                      <td className="muted">{profileKindLabel(p)}</td>
                      <td className="muted">{providerLabel(p.provider, data?.providers)}</td>
                      <td className="num">{p.runs}</td>
                      <td className="num">{p.avgTurnsPerRun.toFixed(1)}</td>
                      <td className="num" title={successTooltip(p)}>{successText(p)}</td>
                      <td className="num">{p.mergedUnits}</td>
                      <td className="num">{p.mergedUnits > 0 ? p.avgReviewRounds.toFixed(1) : "–"}</td>
                      <td className="num">{costCellText(p)}</td>
                      <td className={`num${p.fixRate >= HIGH_FIX_RATE ? " usage-high" : ""}`}>{pctText(p.fixRate)}</td>
                      <td className="num">{workIdlePct(p.workPct)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      )}
    </>
  );
  const secEfficiency = (
    <>
      {(data.cohorts || data.floor || leadLongRows) && (
        <Panel id="efficiency" testid="usage-efficiency-collapse" summary={efficiencySummary(data.cohorts, data.floor)}>
        <section className="usage-efficiency" data-testid="usage-efficiency-strip">
          {data.ledgerCoverage?.hasGap && (
            <div className="small muted usage-coverage-gap" data-testid="usage-coverage-gap" title={data.ledgerCoverage.note ?? undefined}>
              <span className="usage-estimate usage-low-coverage">coverage gap</span>{" "}
              {data.ledgerCoverage.note}
            </div>
          )}
          {data.cohorts && (
            <>
              <div className="usage-cohort-tiles">
                {COHORT_METRICS.map((m) => {
                  const c = data.cohorts!;
                  const delta = c.delta?.[m.key];
                  const { trend } = deltaTrend(delta, m.higherIsBetter);
                  return (
                    <div className="usage-cohort-tile" key={m.key} data-metric={m.key} data-trend={trend}>
                      <div className="usage-cohort-label small">{m.label}</div>
                      <div className="usage-cohort-value">{cohortValueText(m.kind, c.recent[m.key])}</div>
                      <div className={`usage-delta usage-delta-${trend} small`}>{deltaText(m.kind, delta)}</div>
                      <div className="usage-cohort-prior small muted">prior {cohortValueText(m.kind, c.prior[m.key])}</div>
                    </div>
                  );
                })}
              </div>
              <div className="small muted">
                Last {data.cohorts.recent.units} vs Prior {data.cohorts.prior.units} merged units
                {data.cohorts.comparisonHeld && <> · comparison held (incomplete coverage: {(data.cohorts.gapDays ?? []).join(", ")})</>}
              </div>
            </>
          )}
          {data.floor && (
            <div className="usage-floor" data-testid="usage-floor">
              {floorSegments(data.floor).every((g) => g.usd === 0) ? (
                <div className="small muted">no spend recorded yet</div>
              ) : (
                <>
                  <div className="usage-floor-bar" role="img" aria-label="Clean shipping vs waste share of spend">
                    {floorSegments(data.floor).filter((g) => g.share > 0).map((g) => (
                      <div key={g.key} className={`usage-floor-seg usage-floor-${g.key}`} style={{ width: `${g.share * 100}%` }} title={`${g.label}: ${usdText(g.usd)} (${pct(g.share)})`} />
                    ))}
                  </div>
                  <div className="usage-floor-legend small">
                    {floorSegments(data.floor).map((g) => (
                      <span key={g.key} className="usage-floor-key"><i className={`usage-floor-dot usage-floor-${g.key}`} />{g.label} {pctText(g.share)} · {usdText(g.usd)}</span>
                    ))}
                  </div>
                </>
              )}
              <div className="usage-floor-callout small">
                Clean-run floor: <strong>{usdText(data.floor.cleanCostPerUnit)}</strong>/unit · <strong>{tokText(data.floor.cleanTokensPerUnit)}</strong> tokens/unit
                {data.floor.cleanShare !== null && <> · clean {pctText(data.floor.cleanShare)} of spend</>}
              </div>
            </div>
          )}
          {leadLongRows && (
            <div className="usage-lead-long-turns" data-testid="usage-lead-long-turns">
              <div className="usage-cohort-label small">Lead turns &gt; {data.leadLongTurns!.threshold}{activeSquad ? ` · ${squadLabel(activeSquad)}` : ""}</div>
              {leadLongRows.map((r) => (
                <div className="small" key={r.key} data-bucket={r.key}>
                  {r.label}: <strong>{r.turns}</strong> turns · {usdText(r.costUsd)} · {pctText(r.pct)}
                </div>
              ))}
            </div>
          )}
        </section>
      </Panel>
      )}
    </>
  );
  const secLaneRole = (
    <>
      {laneRoleTile && laneRoleTile.length > 0 && (
        <Panel id="lane-role" testid="usage-lane-role-panel" summary="Long turns by lane × role">
            <div className="usage-lane-role" data-testid="usage-lane-role">
              <div className="usage-cohort-label small">Long turns by lane × role (sorted by loop $)</div>
              <div className="usage-table-wrap">
                <table className="usage-table">
                  <thead><tr><th>Lane</th><th>Role</th><th className="num">Productive</th><th className="num">Waiting</th><th className="num">Loop</th><th className="num">Other</th></tr></thead>
                  <tbody>
                    {laneRoleTile.map((r) => (
                      <tr key={r.key} data-lane={r.lane} data-role={r.role}>
                        <td>{r.lane || "—"}</td><td>{r.role}</td>
                        {(["productive", "waiting", "loop", "other"] as const).map((k) => (
                          <td key={k} className="num">{r[k].turns} · {usdText(r[k].costUsd)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
        </Panel>
      )}
    </>
  );
  const pricingGaps = providersWithPricingGaps();
  const secWorkflows = (
    <>
      {(data.savings || workflows.length > 0) && (
        <Panel id="workflows" testid="usage-workflows-collapse" summary={workflowSummary(data.savings, workflows.length)}>
        <section className="usage-workflows" data-testid="usage-workflows">
          <div className="usage-review-head">
            <div className="usage-sub">Savings vs solo workflow &amp; Model × Stakes → Reviewer pairs</div>
            <a className="usage-export" href={usageExportMdUrl(activeSquad)} download data-testid="usage-export-md">Export Benchmark (.md)</a>
          </div>
          {data.savings && (
            <div className="usage-saving-cards">
              <div className="usage-saving-card" data-testid="usage-saving-routing">
                <div className="usage-cohort-label small">Model routing saved</div>
                <div className="usage-cohort-value">{usdText(data.savings.routingSavingsUsd)}{data.savings.routingSavingsPct !== null && <small> · {pctText(data.savings.routingSavingsPct)}</small>}</div>
                <div className="small muted">API-equivalent vs all-Opus {usdText(data.savings.soloOpusBaselineUsd)}</div>
              </div>
              <div className="usage-saving-card" data-testid="usage-saving-quality">
                <div className="usage-cohort-label small">Quality (1st-try PASS)</div>
                <div className="usage-cohort-value">{pctText(qualitySummary.firstTryPassRate)}{qualitySummary.knownReviewUnits > 0 && <small> · n={qualitySummary.knownReviewUnits}</small>}</div>
                <div className="small muted">fix-after-merge {pctText(qualitySummary.fixAfterMergeRate)} of {qualitySummary.totalUnits} merged</div>
              </div>
              <div className="usage-saving-card" data-testid="usage-saving-context">
                <div className="usage-cohort-label small">Brief/split context saved</div>
                <div className="usage-cohort-value">{tokText(data.savings.contextSavingsTokens)}<small> tokens</small></div>
                <div className="small muted">vs monolithic {tokText(data.savings.monolithicBaselineTokens)}</div>
              </div>
              <div className="usage-saving-card" data-testid="usage-saving-speedup">
                <div className="usage-cohort-label small">Parallel speedup</div>
                <div className="usage-cohort-value">{speedupText(data.savings.parallelSpeedup)}</div>
                <div className="small muted">agent work / wall clock</div>
              </div>
              <div className="usage-saving-card" data-testid="usage-saving-loc">
                <div className="usage-cohort-label small">API-equivalent cost / 100&nbsp;LOC</div>
                <div className="usage-cohort-value">{usdText(data.savings.costPer100Loc)}</div>
                <div className="small muted">{usdText(data.savings.costPerMergedUnit)}/unit · {data.savings.totalLocChanged.toLocaleString()} LOC</div>
                {data.savings.ratioNote && <div className="small muted" data-testid="usage-saving-ratio-note">{data.savings.ratioNote}</div>}
              </div>
            </div>
          )}
          {workflows.length === 0 ? (
            <div className="small muted">no merged units tagged yet</div>
          ) : (
            <div className="usage-table-wrap">
              <table className="usage-table" data-testid="usage-workflow-table">
                <thead>
                  <tr>
                    <th title="Implementer model · stakes -> reviewer family">Model × Stakes → Reviewer</th>
                    <th className="num">Units</th>
                    <th className="num">1st-try PASS %</th>
                    <th className="num">Avg rev rounds</th>
                    <th className="num">Cost/unit</th>
                    <th className="num">Cost/100 LOC</th>
                    <th className="num">Avg cycle</th>
                    <th className="num">Fix rate</th>
                  </tr>
                </thead>
                <tbody>
                  {workflows.map((w) => (
                    <tr key={w.workflowMode} data-workflow={w.workflowMode}>
                      <td>
                        {w.workflowMode}
                        {formatFamilySuffix(w.byFamily) && <span className="small muted" title="Per quota family; $/unit (implementerCostUsd) includes implementer runs whose unit never merged, so it is an upper bound"> ({formatFamilySuffix(w.byFamily)})</span>}
                        {lowCostCoverage(w.costCoverage) && (
                          <span className="usage-estimate usage-low-coverage" title={`Cost known for ${pctText(w.costCoverage)} of units; providers without a price row may have missing costs${pricingGaps.length ? ` (${pricingGaps.join(", ")})` : ""}`}>low cost data</span>
                        )}
                      </td>
                      <td className="num">{w.units}</td>
                      <td className="num">{pctText(w.firstTryPassRate)}</td>
                      <td className={`num${w.avgReviewRounds >= HIGH_REVIEW_ROUNDS ? " usage-high" : ""}`}>{w.avgReviewRounds.toFixed(1)}</td>
                      <td className="num">{w.costCoverage === 0 ? "—" : usdText(w.costPerUnit)}</td>
                      <td className="num">{w.costCoverage === 0 ? "—" : usdText(w.costPer100Loc)}</td>
                      <td className="num">{dur(w.avgUnitCycleMs)}</td>
                      <td className={`num${w.fixAfterMergeRate >= HIGH_FIX_RATE ? " usage-high" : ""}`}>{pctText(w.fixAfterMergeRate)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
        </Panel>
      )}
    </>
  );
  const secQuality = (
    <>
      {(data.burstCohorts || qualityByModel.length > 0) && (
        <Panel id="quality" testid="usage-quality-panel" summary="Quality by model &amp; burst size">
          {qualityByModel.length > 0 && (
            <div data-testid="usage-quality-section">
              <div className="usage-sub">Quality by implementer model (sorted by 1st-try PASS %, $/unit tiebreak)</div>
              <div className="usage-table-wrap">
                <table className="usage-table" data-testid="usage-quality-by-model">
                  <thead>
                    <tr>
                      <th>Model</th>
                      <th className="num">Units</th>
                      <th className="num" title="Excludes merged units with reviewSource=none">1st-try PASS %</th>
                      <th className="num" title="Review fix rounds divided by all merged units of this model">Fix rounds/unit (all units)</th>
                      <th className="num" title="Over all merged units of this model">Fix-after-merge % (all units)</th>
                      <th className="num" title="Excludes shared implementer credits">$/unit</th>
                    </tr>
                  </thead>
                  <tbody>
                    {qualityByModel.map((m) => (
                      <tr key={m.model} data-model={m.model} className={m.lowN ? "muted" : undefined} data-low-n={m.lowN ? "1" : undefined}>
                        <td>{m.model}</td>
                        <td className="num" data-label="Units">{m.units}</td>
                        <td className="num" data-label="1st-try PASS %">{pctText(m.firstTryPassRate)} <span className="muted">(n={m.firstTryKnown}{m.lowN ? ", low n" : ""})</span></td>
                        <td className="num" data-label="Fix rounds/unit">{m.fixRoundsPerUnit.toFixed(2)}</td>
                        <td className={`num${m.fixAfterMergeRate >= HIGH_FIX_RATE ? " usage-high" : ""}`} data-label="Fix-after-merge %">{pctText(m.fixAfterMergeRate)}</td>
                        <td className="num" data-label="$/unit">{usdText(m.costPerUnit)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="small muted" data-testid="usage-quality-note">PASS % excludes units with no review record; $/unit excludes shared implementer credits; fix rounds and fix-after-merge use all merged units; "low n" = fewer than {QUALITY_MIN_N} {plainWords ? "pieces of work reviewed" : "reviewed units"}, ranked last.</div>
            </div>
          )}
          {data.burstCohorts && (
            <div data-testid="usage-burst">
              <div className="usage-sub">Parallel burst size at dispatch → outcome (merged units)</div>
              <div className="usage-table-wrap">
                <table className="usage-table" data-testid="usage-burst-table">
                  <thead>
                    <tr><th>Burst</th><th className="num">Units</th><th className="num">1st-try PASS %</th><th className="num">Avg rev rounds</th><th className="num">Fix rate</th><th className="num">Cost/unit</th></tr>
                  </thead>
                  <tbody>
                    {data.burstCohorts.buckets.map((b) => (
                      <tr key={b.key} data-testid="usage-burst-row" data-burst={b.key} className={b.insufficient ? "usage-burst-thin" : undefined}>
                        <td>{b.label}</td>
                        <td className="num">{b.units}</td>
                        <td className="num">{burstCellText(b, b.firstTryPassRate, pctText, data.burstCohorts!.minN)}</td>
                        <td className="num">{burstCellText(b, b.avgReviewRounds, (n) => n.toFixed(1), data.burstCohorts!.minN)}</td>
                        <td className="num">{burstCellText(b, b.fixAfterMergeRate, pctText, data.burstCohorts!.minN)}</td>
                        <td className="num">{burstCellText(b, b.costPerUnit, usdText, data.burstCohorts!.minN)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <BurstSplit cohorts={data.burstCohorts} />
              <div className="small muted" data-testid="usage-burst-note">
                n&lt;{data.burstCohorts.minN} = too few units to compare{data.burstCohorts.unjoined > 0 ? ` · unjoined ${data.burstCohorts.unjoined} (no dispatch burst recorded)` : ""}
              </div>
            </div>
          )}
        </Panel>
      )}
    </>
  );
  const classicDashboard = (
    <div className={`squads-dashboard${stale ? " is-stale" : ""}`} data-testid="squads-dashboard" aria-busy={stale}>
      <div className="usage-title-row">
        <div className="usage-title">Usage</div>
        {data.squads && data.squads.length > 0 && (
          <div className="usage-squad-filter" data-testid="usage-squad-filter" role="group" aria-label="Squad filter">
            <span className="usage-squad-label small muted">Squad:</span>
            {[null, ...data.squads].map((id) => (
              <button
                key={id ?? "all"}
                type="button"
                className={`usage-squad-pill${activeSquad === id ? " is-active" : ""}`}
                data-squad={id ?? "all"}
                aria-pressed={activeSquad === id}
                onClick={() => pickSquad(id)}
              >
                {id ? squadLabel(id) : "All Squads"}
              </button>
            ))}
          </div>
        )}
      </div>
      <div ref={tabsRef} onScroll={measureTabs} className={`usage-tabs${tabsEnd ? " is-end" : ""}`} role="tablist" aria-label="Usage sections" data-testid="usage-tabs" onKeyDown={onTabKey}>
        {USAGE_TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            id={`usage-tab-${t.key}`}
            aria-selected={tab === t.key}
            aria-controls={`usage-tabpanel-${t.key}`}
            tabIndex={tab === t.key ? 0 : -1}
            className="usage-tab"
            data-testid={`usage-tab-${t.key}`}
            data-tab={t.key}
            onClick={() => pickTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="usage-tabpanel" role="tabpanel" id={`usage-tabpanel-${tab}`} aria-labelledby={`usage-tab-${tab}`} tabIndex={0} data-testid={`usage-tabpanel-${tab}`} data-tab={tab}>
        {tab === "overview" && (
          <>
            {secLimits}
            <AngelBezel pin={perfection?.pin ?? null} onOpen={perfection?.onOpen} />
            <TriageCrt now={now} review={review} running={running} status={reviewStatus} error={reviewError} onInterval={changeInterval} onRun={runNow} />
          </>
        )}
        {tab === "providers" && secProviders}
        {tab === "routing" && (<>{secRouting}{secLoops}{secReady}</>)}
        {tab === "quality" && (<>{secQuality}{secPlans}{secPlanRows}</>)}
        {tab === "cost" && (<>{secEfficiency}{secWorkflows}{secProfiles}{secRoles}</>)}
        {tab === "lanes" && (<>{secLanes}{secLaneRole}{secAutonomy}</>)}
      </div>
    </div>
  );
  if (skinOn) {
    return (
      <UsageMockView
        data={data}
        boxes={boxes}
        now={now}
        activeSquad={activeSquad}
        headerProject={project}
        stale={stale}
        refreshError={error}
        onRefresh={() => refresh(true)}
        onPickSquad={pickSquad}
        detailsOpen={mockDetailsOpen}
        onOpenTab={(next) => { pickTab(next); setMockDetailsOpen(true); }}
        onBackToSummary={() => setMockDetailsOpen(false)}
        detailsContent={classicDashboard}
      />
    );
  }
  return classicDashboard;
}
