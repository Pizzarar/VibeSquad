import { Fragment } from "react";
import "./askText.css";

/** Ask text with `code` marks drawn as code. Everything else is shown as written. */
export function AskText({ text }: { text: string | null | undefined }) {
  const parts = (text ?? "").split(/`([^`\n]+)`/);
  return <>{parts.map((part, i) => i % 2 ? <code key={i} className="ask-code">{part}</code> : <Fragment key={i}>{part}</Fragment>)}</>;
}
