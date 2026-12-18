import { cardPayloadSummary } from "./inboxCardType";

/** B8: compact single-line payload preview; when truncated, a native <details> discloses the full text (keyboard + a11y for free). */
export function CardPayloadLine({ cardType, payload, className, testId }: {
  cardType?: string | null;
  payload?: Record<string, unknown> | null;
  className: string;
  testId: string;
}) {
  const short = cardPayloadSummary(cardType, payload);
  if (!short) return null;
  const full = cardPayloadSummary(cardType, payload, Infinity);
  if (full === short) return <div className={className} data-testid={testId}>{short}</div>;
  return (
    <details className={`${className} card-payload-more`} data-testid={testId}>
      <summary title={full}>
        <span className="card-payload-summary">
          <span className="card-payload-preview">{short}</span>{" "}
          <span className="card-payload-toggle">show full</span>
        </span>
      </summary>
      <div className="card-payload-full" data-testid={`${testId}-full`}>{full}</div>
    </details>
  );
}
