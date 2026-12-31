// Shared suite progress renderer for Agent Traffic and selected Timeline / Feature Detail cards (idea-4491).
// Uses useSecondTick for ticking relative ages while keeping a stable polite live region limited to lifecycle headlines.

import { useMemo } from "react";
import { formatSuiteProgress, type SuiteProgressItem } from "./suiteProgressStore.ts";
import { useSecondTick } from "./useSecondTick.ts";
import "./suiteProgress.css";

export function SuiteProgressRow({
  item,
  lastKnown = false,
  compact = false,
  announce = true,
}: {
  item: SuiteProgressItem;
  lastKnown?: boolean;
  compact?: boolean;
  /** False when hosted inside SuiteProgressList, which owns a single stable polite announcer node across key changes. */
  announce?: boolean;
}) {
  const now = useSecondTick();
  const display = formatSuiteProgress(item, now, { lastKnown });
  return (
    <div
      className="sp-row"
      data-testid="suite-progress-row"
      data-suite-key={item.key}
      data-phase={item.phase}
      data-tone={display.tone}
      data-last-known={lastKnown || undefined}
      data-compact={compact || undefined}
    >
      <div
        className="sp-headline"
        role={announce ? "status" : undefined}
        aria-live={announce ? "polite" : undefined}
        aria-atomic={announce ? "true" : undefined}
      >
        {display.headline}
      </div>
      {display.meta.length > 0 && (
        <div className="sp-meta" aria-live="off">
          {display.meta.map((field, idx) => (
            <span key={idx} className="sp-meta-item">{field}</span>
          ))}
        </div>
      )}
    </div>
  );
}

export function SuiteProgressList({
  items,
  lastKnown = false,
  compact = false,
  label = "Suite progress",
}: {
  items: readonly SuiteProgressItem[];
  lastKnown?: boolean;
  compact?: boolean;
  label?: string;
}) {
  // Derive polite announcement strictly from lifecycle headlines (now = 0 ensures ticking elapsed ages can never announce).
  const announcement = useMemo(
    () => items.map(item => formatSuiteProgress(item, 0, { lastKnown }).headline).join(". "),
    [items, lastKnown],
  );
  if (items.length === 0) return null;
  return (
    <div className="sp-list" data-testid="suite-progress-list" role="group" aria-label={label}>
      <div
        className="sp-sr-only"
        data-testid="suite-progress-live"
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {announcement}
      </div>
      {items.map(item => (
        <SuiteProgressRow key={item.key} item={item} lastKnown={lastKnown} compact={compact} announce={false} />
      ))}
    </div>
  );
}
