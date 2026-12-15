import { useEffect, useRef, useState } from "react";
import { closeContextAnswer, useContextAnswer } from "./chatContext";
import { isImeComposing, shouldComposerSubmit } from "./IdeaInbox";
import { usePref } from "./prefs";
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
  const [pending, setPending] = useState(false);
  const [sendKey] = usePref("chat.sendKey");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const lock = useRef(createSendLock());

  const clearTimer = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => clearTimer, []);

  const deliver = async (reply: string) => {
    if (!tryAcquire(lock.current)) return;
    clearTimer();
    setPending(false);
    setBusy(true);
    setError("");
    try {
      await answer.send(reply);
      closeContextAnswer(answer);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      lock.current.held = false;
      setBusy(false);
    }
  };

  const submit = () => {
    const reply = text.trim();
    if (!reply || lock.current.held || timer.current !== null) return;
    if (!answer.undoMs) {
      void deliver(reply);
      return;
    }
    setError("");
    setPending(true);
    timer.current = setTimeout(() => void deliver(reply), answer.undoMs);
  };

  const cancel = () => {
    if (lock.current.held) return;
    if (timer.current === null) closeContextAnswer(answer);
    else {
      clearTimer();
      setPending(false);
      textarea.current?.focus();
    }
  };

  return <form className="vs-context-answer" aria-label="Answer in context"
    onSubmit={event => { event.preventDefault(); submit(); }}
    onKeyDown={event => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      } else if (event.target === textarea.current && shouldComposerSubmit(event) &&
        (sendKey !== "ctrl-enter" || event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        if (!event.repeat) submit();
      }
    }}>
    <label>
      {answer.question}
      <textarea ref={textarea} autoFocus value={text} onChange={event => setText(event.target.value)} readOnly={pending || busy}
        placeholder={sendKey === "ctrl-enter" ? "Ctrl+Enter to send" : "Enter to send"} />
    </label>
    {pending ? <>
      <span role="status">Sending shortly…</span>
      <button type="button" className="btn" onClick={cancel}>Undo</button>
      <button type="button" className="btn" onClick={() => void deliver(text.trim())}>Send now</button>
    </> : <>
      <button type="submit" className="btn" disabled={busy || !text.trim()}>{busy ? "Sending…" : "Send answer"}</button>
      <button type="button" className="btn" disabled={busy} onClick={cancel}>Cancel</button>
    </>}
    {error && <span role="alert">{error}</span>}
  </form>;
}
