import type { ReactNode } from "react";

export function DroppedQueuedBanner<T extends { id: string; agentId: string; text: string }>({
  items, heading, actions, status, testId = "dropped-queued-banner",
}: {
  items: readonly T[];
  heading: string;
  actions: (item: T) => ReactNode;
  status?: (item: T) => ReactNode;
  testId?: string;
}) {
  if (!items.length) return null;
  return (
    <div className="dropped-queued-banner warning-banner" data-testid={testId} role="alert">
      <div>
        <strong>{heading}</strong>
        <div className="dropped-queued-list">
          {items.map((item) => (
            <div key={`${item.agentId}:${item.id}`} className="dropped-queued-item" data-testid={`dropped-queued-item-${item.id}`}>
              <div className="dropped-queued-actions">{actions(item)}</div>
              <pre className="dropped-queued-text">{item.text}</pre>
              {status?.(item)}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
