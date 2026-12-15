import { useRef, useState } from "react";
import { closeContextAnswer, useContextAnswer } from "./chatContext";
import { useDeviceRole, useLocalReadOnly } from "./userName";
import { createSendLock, tryAcquire } from "./sendGuard";

export function ContextAnswerForm({ agentId }: { agentId: string }) {
  const answer = useContextAnswer(agentId);
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  return role === "owner" && !readOnly && answer && <AnswerForm key={answer.requestId} answer={answer} />;
}

function AnswerForm({ answer }: { answer: NonNullable<ReturnType<typeof useContextAnswer>> }) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(createSendLock());

  return <form className="vs-context-answer" aria-label="Answer in context" onSubmit={async event => {
    event.preventDefault();
    if (!text.trim() || !tryAcquire(lock.current)) return;
    setBusy(true);
    setError("");
    try {
      await answer.send(text.trim());
      closeContextAnswer(answer);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      lock.current.held = false;
      setBusy(false);
    }
  }}>
    <label>
      {answer.question}
      <textarea autoFocus value={text} onChange={event => setText(event.target.value)} disabled={busy} />
    </label>
    <button type="submit" className="btn" disabled={busy || !text.trim()}>Send answer</button>
    <button type="button" className="btn" disabled={busy} onClick={() => closeContextAnswer(answer)}>Cancel</button>
    {error && <span role="alert">{error}</span>}
  </form>;
}
