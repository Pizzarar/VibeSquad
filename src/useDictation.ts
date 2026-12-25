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

export function useDictation(onSaid: (said: string) => void, onError?: (message: string) => void) {
  const [listening, setListening] = useState(false);
  const rec = useRef<Recognizer | null>(null);
  const said = useRef(onSaid);
  const failed = useRef(onError);
  said.current = onSaid;
  failed.current = onError;
  useEffect(() => () => {
    const r = rec.current;
    if (!r) return;
    r.onresult = r.onend = null;
    r.stop();
  }, []);
  const toggle = () => {
    if (listening) return rec.current?.stop();
    const C = speechCtor();
    if (!C) return;
    const r = new C();
    r.lang = navigator.language || "en-US";
    r.interimResults = false;
    r.onresult = (e) => said.current(Array.from(e.results as ArrayLike<any>).map((x) => x[0].transcript).join(" "));
    r.onend = () => setListening(false);
    r.onerror = (e) => {
      setListening(false);
      if (e?.error === "aborted" || e?.error === "no-speech") return;
      failed.current?.(e?.error === "not-allowed" || e?.error === "service-not-allowed" ? "Dictation needs permission to use the microphone." : "Dictation isn't working on this device right now.");
    };
    rec.current = r;
    setListening(true);
    try { r.start(); } catch { setListening(false); failed.current?.("Dictation isn't working on this device right now."); }
  };
  return { supported: speechCtor() !== null, listening, toggle };
}
