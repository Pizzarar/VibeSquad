// Quick-view usage strip tucked onto the Floor tab (between Now/Coming and Recent outcomes).
// Reuses useUsage(squad) (/__vibesquad/providers/usage) and pure helpers from floorUsageStripLogic.ts.

import { useMemo, useState } from "react";
import { useUsage } from "./UsageDashboard";
import { requestOpenUsage } from "./usageHelpers";
import {
  FLOOR_USAGE_MODE_KEY,
  FLOOR_USAGE_OPEN_KEY,
  buildFloorUsageStripModel,
  parseFloorUsageMode,
  parseFloorUsageOpen,
  serializeFloorUsageOpen,
  type FloorUsageMode,
  type FloorUsageRow,
} from "./floorUsageStripLogic";
import "./floorUsageStrip.css";

export type FloorUsageStripProps = {
  squad?: string | null;
  now: number;
  onOpenUsage?: () => void;
};

function readStored(key: string): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
  } catch {
    // Ignore storage failures (private mode / quota).
  }
}

function MeterBar({ row, compact = false }: { row: FloorUsageRow; compact?: boolean }) {
  const hasValue = row.hasFreshData || row.staleReading;
  const pct = hasValue ? Math.max(0, Math.min(100, row.fillPct)) : 0;
  const ariaLabel = row.note
    ? `${row.fullLabel}: ${row.detailPctLabel}. ${row.note}`
    : `${row.fullLabel}: ${row.detailPctLabel}`;
  return (
    <span
      className={`floor-usage-bar${compact ? " is-compact" : ""}${row.staleReading ? " is-stale" : ""}`}
      role="progressbar"
      aria-label={ariaLabel}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={hasValue ? pct : undefined}
    >
      <span
        className={`floor-usage-bar-fill tone-${row.tone}${row.staleReading ? " is-stale" : ""}`}
        style={{ width: `${pct}%` }}
      />
    </span>
  );
}

export function FloorUsageStrip({ squad = null, now, onOpenUsage }: FloorUsageStripProps) {
  const { data, error, refresh } = useUsage(squad ?? null);
  const [open, setOpen] = useState<boolean>(() => parseFloorUsageOpen(readStored(FLOOR_USAGE_OPEN_KEY)));
  const [mode, setMode] = useState<FloorUsageMode>(() => parseFloorUsageMode(readStored(FLOOR_USAGE_MODE_KEY)));

  const model = useMemo(
    () => buildFloorUsageStripModel(data, now, { error }),
    [data, now, error],
  );

  const toggleOpen = () => {
    const next = !open;
    setOpen(next);
    writeStored(FLOOR_USAGE_OPEN_KEY, serializeFloorUsageOpen(next));
  };

  const toggleMode = () => {
    const next: FloorUsageMode = mode === "compact" ? "table" : "compact";
    setMode(next);
    writeStored(FLOOR_USAGE_MODE_KEY, next);
  };

  const expandTable = () => {
    setOpen(true);
    setMode("table");
    writeStored(FLOOR_USAGE_OPEN_KEY, serializeFloorUsageOpen(true));
    writeStored(FLOOR_USAGE_MODE_KEY, "table");
  };

  const openFullUsage = () => {
    if (onOpenUsage) onOpenUsage();
    else requestOpenUsage();
  };

  const isTable = open && mode === "table";

  return (
    <section
      className={`floor-usage-strip${open ? "" : " is-collapsed"}${isTable ? " is-table" : ""}`}
      aria-label="Usage quick view"
      data-testid="floor-usage-strip"
      data-mode={open ? mode : "collapsed"}
    >
      <div className="floor-usage-bar-row">
        <div className="floor-usage-lead">
          <span className="floor-usage-label">Usage</span>
          {model.summaryPill && (
            <span
              className={`floor-usage-pill tone-${model.summaryPill.tone}`}
              data-testid="floor-usage-summary-pill"
              title={model.narrowSummary}
            >
              {model.summaryPill.text}
            </span>
          )}
          {open && model.spendSummary && (
            <span className="floor-usage-spend-inline" title={`Today: ${model.spendSummary.todayText} · 7d: ${model.spendSummary.weekText}`}>
              {`Today ${model.spendSummary.todayText}`}
            </span>
          )}
          {model.refreshError && (model.state === "ready" || model.state === "empty") && (
            <button
              type="button"
              className="floor-usage-btn is-warn"
              data-testid="floor-usage-retry"
              title={`Could not refresh usage: ${model.refreshError}`}
              onClick={() => refresh(true)}
            >
              Retry
            </button>
          )}
        </div>

        {open && mode === "compact" && model.state === "ready" && (
          <div className="floor-usage-meters" data-testid="floor-usage-meters">
            {model.compactRows.map((row) => (
              <div
                key={row.key}
                className={`floor-usage-meter tone-${row.tone}${row.staleReading ? " is-stale" : ""}`}
                data-testid="floor-usage-meter"
                data-provider={row.providerId}
                title={[row.fullLabel, row.detailPctLabel, row.resetText, row.statusLabel, row.note].filter(Boolean).join(" · ")}
              >
                <div className="floor-usage-meter-top">
                  <span className="floor-usage-meter-name">{row.compactLabel}</span>
                  <span className={`floor-usage-meter-pct tone-${row.tone}`}>{row.compactPctLabel}</span>
                </div>
                <div className="floor-usage-meter-bottom">
                  <MeterBar row={row} compact />
                  <span className={`floor-usage-meter-reset${row.staleReading ? " is-stale" : ""}`}>
                    {row.shortResetEt}
                  </span>
                </div>
              </div>
            ))}
            {model.hiddenCompactCount > 0 && (
              <button
                type="button"
                className="floor-usage-more"
                data-testid="floor-usage-more"
                onClick={expandTable}
                title="Show all provider limits in table view"
              >
                {`+${model.hiddenCompactCount} more`}
              </button>
            )}
          </div>
        )}

        {open && model.state === "loading" && (
          <div className="floor-usage-quiet" data-testid="floor-usage-loading">
            Loading usage…
          </div>
        )}

        {open && model.state === "empty" && (
          <div
            className={`floor-usage-quiet${model.refreshError ? " is-error" : ""}`}
            data-testid="floor-usage-empty"
          >
            <span>
              {model.refreshError
                ? "No provider limits reported yet · refresh failed"
                : "No provider limits reported yet"}
            </span>
          </div>
        )}

        {open && model.state === "error" && (
          <div className="floor-usage-quiet is-error" data-testid="floor-usage-error">
            <span>Could not load usage</span>
            <button
              type="button"
              className="floor-usage-btn"
              data-testid="floor-usage-retry"
              onClick={() => refresh(true)}
            >
              Retry
            </button>
          </div>
        )}

        <div className="floor-usage-controls">
          {open && model.state === "ready" && (
            <button
              type="button"
              className={`floor-usage-btn${isTable ? " is-active" : ""}`}
              data-testid="floor-usage-toggle-mode"
              aria-expanded={isTable}
              onClick={toggleMode}
            >
              {isTable ? "Compact" : "Table"}
            </button>
          )}
          <button
            type="button"
            className="floor-usage-btn"
            data-testid="floor-usage-toggle-open"
            aria-expanded={open}
            onClick={toggleOpen}
          >
            {open ? "Hide" : "Show"}
          </button>
          <button
            type="button"
            className="floor-usage-btn is-link"
            data-testid="floor-usage-open-full"
            onClick={openFullUsage}
          >
            Usage ↗
          </button>
        </div>
      </div>

      {isTable && model.state === "ready" && (
        <div className="floor-usage-table-wrap" data-testid="floor-usage-table">
          <table className="floor-usage-table">
            <thead>
              <tr>
                <th scope="col">Provider / Window</th>
                <th scope="col">Usage</th>
                <th scope="col">Reset (ET)</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {model.rows.map((row) => (
                <tr
                  key={row.key}
                  className={`floor-usage-row${row.staleReading ? " is-stale" : ""}`}
                  data-testid="floor-usage-row"
                  data-provider={row.providerId}
                  title={row.note || undefined}
                >
                  <td className="floor-usage-cell-name">
                    <span className="floor-usage-row-name">{row.fullLabel}</span>
                    {row.note && <span className="floor-usage-row-note">{row.note}</span>}
                  </td>
                  <td className="floor-usage-cell-bar">
                    <div className="floor-usage-bar-cell">
                      <MeterBar row={row} />
                      <span className={`floor-usage-bar-text tone-${row.tone}`}>{row.detailPctLabel}</span>
                    </div>
                  </td>
                  <td className="floor-usage-cell-reset">{row.resetText || "—"}</td>
                  <td className="floor-usage-cell-status">
                    <span className={`floor-usage-status tone-${row.tone}${row.staleReading ? " is-stale" : ""}`}>
                      {row.statusLabel}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={4} className="floor-usage-table-foot">
                  {model.spendSummary && (
                    <span className="floor-usage-foot-spend">
                      <span>{`Today ${model.spendSummary.todayText}`}</span>
                      <span aria-hidden="true"> · </span>
                      <span>{`7d ${model.spendSummary.weekText}`}</span>
                    </span>
                  )}
                  <span className="floor-usage-foot-asof">
                    {model.refreshError
                      ? `Refresh failed — showing last reading`
                      : model.asOfText}
                  </span>
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </section>
  );
}
