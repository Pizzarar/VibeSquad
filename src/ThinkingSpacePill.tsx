import "./thinkingSpacePill.css";

export function ThinkingSpacePill({ onOpenPromises }: { onOpenPromises?: () => void }) {
  const label = "Thinking space · nothing runs until you Apply";
  return onOpenPromises ? (
    <button type="button" className="thinking-space-pill" title="View this lane’s authorized promises"
      aria-description="Opens this lane’s authorized promises" onClick={onOpenPromises}>
      {label}
    </button>
  ) : (
    <span className="thinking-space-pill">{label}</span>
  );
}
