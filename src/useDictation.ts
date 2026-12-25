// Speech to text through the browser's own recognizer (Chrome/WebView). `supported` is false where there is none: show no button.
import { useEffect, useRef, useState } from "react";

type Recognizer = { lang: string; interimResults: boolean; onresult: ((e: any) => void) | null; onend: (() => void) | null; onerror?: ((e: any) => void) | null; start(): void; stop(): void };
type SpeechCtor = new () => Recognizer;
const speechCtor = (): SpeechCtor | null => {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: SpeechCtor; webkitSpeechRecognition?: SpeechCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};

/** Adds what was said to the end of what is already typed. */
export const appendSaid = (text: string, said: string) => `${text}${text && !/\s$/.test(text) ? " " : ""}${said}`;

export function useDictation(
  onSaid: (said: string) => void,
  onError?: (message: string) => void,
  active = true,
  opts?: { flushInterim?: boolean },
) {
  const [listening, setListening] = useState(false);
  const rec = useRef<Recognizer | null>(null);
  const said = useRef(onSaid);
  const failed = useRef(onError);
  const flushRef = useRef(Boolean(opts?.flushInterim));
  const interimRef = useRef("");
  const committedIdxRef = useRef(0);
  said.current = onSaid;
  failed.current = onError;
  flushRef.current = Boolean(opts?.flushInterim);
  const flushInterim = () => {
    const text = interimRef.current.trim();
    if (!text) return;
    interimRef.current = "";
    said.current(text);
  };
  const stopNow = () => {
    const r = rec.current;
    if (!r) return;
    if (flushRef.current) flushInterim();
    rec.current = null;
    committedIdxRef.current = 0;
    interimRef.current = "";
    r.onresult = r.onend = r.onerror = null;
    setListening(false);
    try { r.stop(); } catch { /* already stopped */ }
  };
  useEffect(() => stopNow, []);
  useEffect(() => {
    if (!active) stopNow();
  }, [active]);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVis = () => { if (document.hidden) stopNow(); };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);
  const toggle = () => {
    if (listening) return rec.current?.stop();
    if (!active) return;
    const C = speechCtor();
    if (!C) return;
    const r = new C();
    r.lang = navigator.language || "en-US";
    r.interimResults = flushRef.current;
    interimRef.current = "";
    committedIdxRef.current = 0;
    r.onresult = (e) => {
      if (rec.current !== r) return;
      const results = Array.from(e.results as ArrayLike<any>);
      if (!flushRef.current) {
        said.current(results.map((x) => x[0].transcript).join(" "));
        return;
      }
      if (results.length < committedIdxRef.current) committedIdxRef.current = 0;
      const finals: string[] = [];
      const interims: string[] = [];
      for (let i = committedIdxRef.current; i < results.length; i++) {
        const res = results[i];
        const text = String(res?.[0]?.transcript ?? "").trim();
        if (!text) continue;
        if (res?.isFinal === false) {
          interims.push(text);
        } else {
          finals.push(text);
          if (res?.isFinal === true) committedIdxRef.current = i + 1;
        }
      }
      interimRef.current = interims.join(" ");
      if (finals.length) said.current(finals.join(" "));
    };
    r.onend = () => {
      if (rec.current === r) {
        if (flushRef.current) flushInterim();
        rec.current = null;
        committedIdxRef.current = 0;
        interimRef.current = "";
      }
      setListening(false);
    };
    r.onerror = (e) => {
      if (rec.current === r) {
        if (flushRef.current) flushInterim();
        rec.current = null;
        committedIdxRef.current = 0;
        interimRef.current = "";
      }
      setListening(false);
      if (e?.error === "aborted" || e?.error === "no-speech") return;
      failed.current?.(e?.error === "not-allowed" || e?.error === "service-not-allowed" ? "Dictation needs permission to use the microphone." : "Dictation isn't working on this device right now.");
    };
    rec.current = r;
    setListening(true);
    try { r.start(); } catch { rec.current = null; interimRef.current = ""; committedIdxRef.current = 0; setListening(false); failed.current?.("Dictation isn't working on this device right now."); }
  };
  return { supported: speechCtor() !== null, listening, toggle };
}
