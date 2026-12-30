// Shared suite progress renderer for Agent Traffic and selected Timeline / Feature Detail cards (idea-4491).
// Uses useSecondTick for ticking relative ages while keeping role="status" limited to lifecycle headline changes.

import { formatSuiteProgress, type SuiteProgressItem } from "./suiteProgress.ts";
import { useSecondTick } from "./useSecondTick.ts";
import "./suiteProgress.css";

export function SuiteProgressRow({
  item,
  lastKnown = false,
  compact = false,
}: {
  item: SuiteProgressItem;
  lastKnown?: boolean;
  compact?: boolean;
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
      <div className="sp-headline" role="status" aria-live="polite" aria-atomic="true">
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
  if (items.length === 0) return null;
  return (
    <div className="sp-list" data-testid="suite-progress-list" role="group" aria-label={label}>
      {items.map(item => (
        <SuiteProgressRow key={item.key} item={item} lastKnown={lastKnown} compact={compact} />
      ))}
    </div>
  );
}
