import { useCallback, useEffect, useRef, useState } from "react";
import { closeContextAnswer, useContextAnswer } from "./chatContext";
import { isImeComposing, shouldComposerSubmit } from "./IdeaInbox";
import { showPinToast } from "./PinIdeas";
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
  const [remainingSec, setRemainingSec] = useState(0);
  const [sendKey] = usePref("chat.sendKey");
  const pending = useRef<{ reply: string; timer: ReturnType<typeof setTimeout>; countdown: ReturnType<typeof setInterval> } | null>(null);
  const mounted = useRef(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const lock = useRef(createSendLock());

  const clearPending = useCallback(() => {
    if (!pending.current) return;
    clearTimeout(pending.current.timer);
    clearInterval(pending.current.countdown);
    pending.current = null;
  }, []);

  const deliver = useCallback(async (reply: string) => {
    if (!tryAcquire(lock.current)) return;
    clearPending();
    if (mounted.current) {
      setRemainingSec(0);
      setBusy(true);
      setError("");
    }
    try {
      await answer.send(reply);
      closeContextAnswer(answer);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      if (mounted.current) setError(message);
      else showPinToast(`Could not send answer: ${message}`);
    } finally {
      lock.current.held = false;
      if (mounted.current) setBusy(false);
    }
  }, [answer, clearPending]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Leaving the chat commits a queued answer and closes this request before it can be reopened.
      if (pending.current) void deliver(pending.current.reply);
      if (lock.current.held) closeContextAnswer(answer);
    };
  }, [answer, deliver]);

  const submit = () => {
    const reply = text.trim();
    if (!reply || lock.current.held || pending.current) return;
    if (!answer.undoMs) {
      void deliver(reply);
      return;
    }
    const deadline = Date.now() + answer.undoMs;
    const tick = () => setRemainingSec(Math.max(1, Math.ceil((deadline - Date.now()) / 1000)));
    setError("");
    tick();
    pending.current = {
      reply,
      timer: setTimeout(() => void deliver(reply), answer.undoMs),
      countdown: setInterval(tick, 200),
    };
  };

  const cancel = () => {
    if (lock.current.held) return;
    if (!pending.current) closeContextAnswer(answer);
    else {
      clearPending();
      setRemainingSec(0);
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
      <textarea ref={textarea} autoFocus rows={2} value={text} onChange={event => setText(event.target.value)} readOnly={remainingSec > 0 || busy}
        placeholder={sendKey === "ctrl-enter" ? "Ctrl+Enter to send" : "Enter to send"} />
    </label>
    {remainingSec > 0 ? <>
      <span role="status">Sending in {remainingSec}s…</span>
      <button type="button" className="btn" onClick={cancel}>Undo</button>
      <button type="button" className="btn" onClick={() => { if (pending.current) void deliver(pending.current.reply); }}>Send now</button>
    </> : <>
      <button type="submit" className="btn" disabled={busy || !text.trim()}>{busy ? "Sending…" : "Send answer"}</button>
      <button type="button" className="btn" disabled={busy} onClick={cancel}>Cancel</button>
    </>}
    {error && <span role="alert">{error}</span>}
  </form>;
}
