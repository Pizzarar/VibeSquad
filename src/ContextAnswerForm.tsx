import { useCallback, useEffect, useRef, useState } from "react";
import { closeContextAnswer, useContextAnswer } from "./chatContext";
import { isImeComposing, shouldComposerSubmit } from "./IdeaInbox";
import { foldTarget, useFoldReady } from "./oneChatFoldReady";
import { getOneChatArmed, setOneChatChip, type OneChatChip } from "./oneChatPrefill";
import { addOneChatReceipt } from "./oneChatReceipts";
import { showPinToast } from "./PinIdeas";
import { focusOneChat, prefillOverlordChat } from "./prefillOverlordChat";
import { usePref } from "./prefs";
import { useDeviceRole, useLocalReadOnly } from "./userName";
import { createSendLock, restoredDraft, tryAcquire } from "./sendGuard";

// Keep drafts in memory for the life of the page only: answer.requestId is a page-local counter that restarts at 1 on reload.
const LEGACY_STORAGE_PREFIXES = ["vs.draft:ctx-answer:", "ctx-answer:"];
function purgeLegacyContextDrafts(): void {
  try {
    if (typeof localStorage === "undefined" || typeof localStorage.length !== "number" || typeof localStorage.key !== "function") return;
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && LEGACY_STORAGE_PREFIXES.some(p => key.startsWith(p))) toRemove.push(key);
    }
    for (const key of toRemove) localStorage.removeItem(key);
  } catch {
    /* storage unavailable */
  }
}
purgeLegacyContextDrafts();

type ContextDraftTarget = { requestId: number; agentId: string; question: string };
type MemoryDraft = { agentId: string; question: string; text: string };
const memoryDrafts = new Map<string, MemoryDraft>();
const memoryDraftKey = (t: ContextDraftTarget) => `${t.requestId}\0${t.agentId}\0${t.question}`;

function getMemoryDraft(target: ContextDraftTarget): string {
  const entry = memoryDrafts.get(memoryDraftKey(target));
  if (!entry || entry.agentId !== target.agentId || entry.question !== target.question) return "";
  return entry.text;
}

function setMemoryDraft(target: ContextDraftTarget, text: string): void {
  const key = memoryDraftKey(target);
  if (text) memoryDrafts.set(key, { agentId: target.agentId, question: target.question, text });
  else memoryDrafts.delete(key);
}

function clearMemoryDraft(target: ContextDraftTarget): void {
  const key = memoryDraftKey(target);
  const entry = memoryDrafts.get(key);
  if (entry && entry.agentId === target.agentId && entry.question === target.question) memoryDrafts.delete(key);
}

// One Chat fold F4 (idea-3240): the free text is typed in One Chat, behind this chip. The form keeps the question, the undo
// countdown and its buttons. `vs.onechat.fold.f4` = "0", or no One Chat on screen, keeps the box here.
const CHIP_LABEL = "Context question";
const preview = (text: string) => text.length > 140 ? `${text.slice(0, 139)}…` : text;

export function ContextAnswerForm({ agentId }: { agentId: string }) {
  const answer = useContextAnswer(agentId);
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  return role === "owner" && !readOnly && answer && <AnswerForm key={memoryDraftKey(answer)} answer={answer} />;
}

function AnswerForm({ answer }: { answer: NonNullable<ReturnType<typeof useContextAnswer>> }) {
  const [text, setText] = useState(() => getMemoryDraft(answer));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [remainingSec, setRemainingSec] = useState(0);
  const [sendKey] = usePref("chat.sendKey");
  // Typed in this box (or restored from a failed send): it stays here, even if One Chat shows up later.
  const [own, setOwn] = useState(() => !!getMemoryDraft(answer));
  const folded = useFoldReady("f4") && !own;
  // `via` = the One Chat (agent id) the reply came from; undefined = typed here.
  const pending = useRef<{ reply: string; via?: string; timer: ReturnType<typeof setTimeout>; countdown: ReturnType<typeof setInterval> } | null>(null);
  const mounted = useRef(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const lock = useRef(createSendLock());

  const fromChat = useRef<OneChatChip["payload"]["send"]>(() => {});
  const chip = useRef<OneChatChip>({ label: `${CHIP_LABEL}: ${answer.question}`, tone: "blocking", payload: { send: reply => fromChat.current(reply) } });

  /** An undone or failed One Chat reply goes back to where it was typed; to this box if that is gone. */
  const giveBack = useCallback((reply: string) => {
    const chat = foldTarget("f4");
    if (!chat) { setOwn(true); return; }
    setText("");
    clearMemoryDraft(answer);
    setOneChatChip(chip.current);
    prefillOverlordChat(chat, reply);
  }, [answer]);

  const clearPending = useCallback(() => {
    if (!pending.current) return;
    clearTimeout(pending.current.timer);
    clearInterval(pending.current.countdown);
    pending.current = null;
  }, []);

  const deliver = useCallback(async (reply: string, via?: string) => {
    if (!tryAcquire(lock.current)) return;
    clearPending();
    if (mounted.current) {
      setRemainingSec(0);
      setBusy(true);
      setError("");
    }
    try {
      await answer.send(reply);
      if (via !== undefined) addOneChatReceipt(via, `${CHIP_LABEL} · sent: ${preview(reply)}`);
      if (getMemoryDraft(answer).trim() === reply.trim()) clearMemoryDraft(answer);
      closeContextAnswer(answer);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      if (via !== undefined) addOneChatReceipt(via, `${CHIP_LABEL} · not sent (${message}): ${preview(reply)}`, "err");
      if (mounted.current) {
        setError(message ? `Not sent, your text is kept. ${message}` : "Not sent, your text is kept.");
        if (via !== undefined) giveBack(reply);
      } else {
        const cur = getMemoryDraft(answer);
        setMemoryDraft(answer, cur.trim() === reply.trim() ? cur : restoredDraft(reply, cur));
        showPinToast(`Could not send answer: ${message} (draft kept)`);
      }
    } finally {
      lock.current.held = false;
      if (mounted.current) setBusy(false);
    }
  }, [answer, clearPending, giveBack]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Leaving the chat commits a queued answer and closes this request before it can be reopened.
      if (pending.current) void deliver(pending.current.reply, pending.current.via);
      if (lock.current.held) closeContextAnswer(answer);
    };
  }, [answer, deliver]);

  // The chip lives as long as this form does, so a reply never goes to a question that is off screen.
  useEffect(() => {
    if (!folded) return;
    const mine = chip.current;
    if (!pending.current && !lock.current.held) {
      setOneChatChip(mine);
      focusOneChat();
    }
    return () => { if (getOneChatArmed().chip === mine) setOneChatChip(null); };
  }, [folded]);

  const startCountdown = (reply: string, undoMs: number, via?: string) => {
    const deadline = Date.now() + undoMs;
    const tick = () => setRemainingSec(Math.max(1, Math.ceil((deadline - Date.now()) / 1000)));
    setError("");
    tick();
    pending.current = {
      reply,
      via,
      timer: setTimeout(() => void deliver(reply, via), undoMs),
      countdown: setInterval(tick, 200),
    };
  };

  const submit = () => {
    const reply = text.trim();
    if (!reply || lock.current.held || pending.current) return;
    if (answer.undoMs) startCountdown(reply, answer.undoMs);
    else void deliver(reply);
  };

  // One Chat's send. With an undo window it is accepted now and delivered by the countdown; without one it goes straight out and
  // a failure is One Chat's to show: it puts the text and the chip back, also after this form is gone.
  fromChat.current = async typed => {
    const reply = typed.trim();
    if (pending.current || !tryAcquire(lock.current)) throw new Error("An answer is already on its way.");
    setError("");
    setText(reply);
    if (answer.undoMs && mounted.current) {
      lock.current.held = false;
      startCountdown(reply, answer.undoMs, foldTarget("f4") ?? "");
      return `${CHIP_LABEL} · sending in ${Math.ceil(answer.undoMs / 1000)}s: ${preview(reply)}`;
    }
    setBusy(true);
    try {
      await answer.send(reply);
      clearMemoryDraft(answer);
      closeContextAnswer(answer);
      return `${CHIP_LABEL} · sent: ${preview(reply)}`;
    } catch (failure) {
      setText("");
      throw failure;
    } finally {
      lock.current.held = false;
      setBusy(false);
    }
  };

  const cancel = () => {
    if (lock.current.held) return;
    if (!pending.current) { clearMemoryDraft(answer); closeContextAnswer(answer); }
    else {
      const { reply, via } = pending.current;
      clearPending();
      setRemainingSec(0);
      if (via === undefined) textarea.current?.focus();
      else {
        addOneChatReceipt(via, `${CHIP_LABEL} · undone, not sent`);
        giveBack(reply);
      }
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
    {folded && !remainingSec && !busy ? <p className="vs-context-answer-ask">{answer.question}</p> : <label>
      {answer.question}
      <textarea ref={textarea} autoFocus={!folded} rows={2} value={text} onChange={event => { setOwn(true); setText(event.target.value); setMemoryDraft(answer, event.target.value); }} readOnly={remainingSec > 0 || busy}
        placeholder={sendKey === "ctrl-enter" ? "Ctrl+Enter to send" : "Enter to send"} />
    </label>}
    {remainingSec > 0 ? <>
      <span role="status">Sending in {remainingSec}s…</span>
      <button type="button" className="btn" onClick={cancel}>Undo</button>
      <button type="button" className="btn" onClick={() => { if (pending.current) void deliver(pending.current.reply, pending.current.via); }}>Send now</button>
    </> : <>
      {folded && !busy
        ? <button type="button" className="btn" onClick={() => { setOneChatChip(chip.current); focusOneChat(); }}>Answer in One Chat</button>
        : <button type="submit" className="btn" disabled={busy || !text.trim()}>{busy ? "Sending…" : "Send answer"}</button>}
      <button type="button" className="btn" disabled={busy} onClick={cancel}>Cancel</button>
    </>}
    {error && <span role="alert">{error}</span>}
  </form>;
}
