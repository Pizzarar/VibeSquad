import "./thinkingSpacePill.css";

export function ThinkingSpacePill({ onOpenPromises }: { onOpenPromises?: () => void }) {
  const label = "Thinking space · nothing builds until you authorize a promise";
  return onOpenPromises ? (
    <button type="button" className="thinking-space-pill" title="View this lane’s promises"
      aria-description="Opens this lane’s promises" onClick={onOpenPromises}>
      {label} <span aria-hidden="true">↗</span>
    </button>
  ) : (
    <span className="thinking-space-pill">{label}</span>
  );
}
