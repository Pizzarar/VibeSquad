// Conference B2: a council guest's answer in the RiffBot thread. The text is UNTRUSTED model output (tier A):
// this file renders it with its own tiny renderer on purpose, NOT MarkdownRenderer, so no `vs:*` block (spin-off, send-to,
// looks-done, decision, riff, ...), link, file chip, citation or image can ever become a live control. Fenced blocks are shown
// as plain code, everything else as text with **bold** and `code` only.
import { Fragment, useEffect, useState, type ReactNode } from "react";
import "./CouncilAsk.css";
import type { CouncilAsk } from "./councilAsk";
import { guestBust, loadBustRegistry } from "./boringBusts";
import { useTheme } from "./useBotFace";
import { Stamp } from "./QuickWinsUi";

type Block = { kind: "text"; text: string } | { kind: "code"; lang: string; code: string };

/** Split guest text into fenced code blocks and text. An unterminated fence runs to the end (shown as code). */
export function guestBlocks(raw: string): Block[] {
  const out: Block[] = [];
  let text: string[] = [];
  let code: string[] | null = null;
  let lang = "";
  const flushText = () => { if (text.length) out.push({ kind: "text", text: text.join("\n") }); text = []; };
  for (const line of String(raw ?? "").split("\n")) {
    const fence = /^\s*(```+|~~~+)\s*([^\s`]*)\s*(.*)$/.exec(line);
    if (code === null) {
      if (fence) { flushText(); code = []; lang = fence[2]; } else text.push(line);
    } else if (fence && !fence[2] && !fence[3]) {
      out.push({ kind: "code", lang, code: code.join("\n") }); code = null;
    } else code.push(line);
  }
  if (code !== null) out.push({ kind: "code", lang, code: code.join("\n") });
  else flushText();
  return out;
}

/** **bold** and `code` only. Anything else (links, images, paths, vs: tokens) stays literal text. */
function inline(text: string): ReactNode[] {
  return text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, i) =>
    /^\*\*[^*\n]+\*\*$/.test(part) ? <strong key={i}>{part.slice(2, -2)}</strong>
      : /^`[^`\n]+`$/.test(part) ? <code key={i} className="tl-icode">{part.slice(1, -1)}</code>
        : <Fragment key={i}>{part}</Fragment>,
  );
}

export function GuestMarkdown({ text }: { text: string }) {
  return (
    <div className="tl-guest-md" data-testid="tl-guest-md">
      {guestBlocks(text).map((b, i) =>
        b.kind === "code" ? (
          <div key={i} className="tl-guest-code" data-testid="tl-guest-code">
            {b.lang && <div className="tl-guest-code-lang">{b.lang}</div>}
            <pre><code>{b.code}</code></pre>
          </div>
        ) : b.text.trim() ? (
          <p key={i} className="tl-guest-p">{inline(b.text)}</p>
        ) : null,
      )}
    </div>
  );
}

/** The guest's face: real `guest-<family>` art once busts.json registers it, else the Buddy bust CSS-tinted per family. */
export function GuestFace({ family, size = 40 }: { family: string; size?: number }) {
  const theme = useTheme();
  const [reg, setReg] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    let live = true;
    loadBustRegistry().then((r) => { if (live) setReg(r); });
    return () => { live = false; };
  }, []);
  const b = guestBust(family, theme, reg);
  return (
    <span className="tl-guest-face" data-testid="tl-guest-face" data-family={family} data-bust={b.role} data-tinted={b.tinted ? "true" : "false"} aria-hidden="true" style={{ width: size, height: size }}>
      <img className="boring-bust-img" src={b.src} alt="" width={size} height={size} style={b.tinted ? { filter: `hue-rotate(${b.hue}deg) saturate(1.35)` } : undefined} />
    </span>
  );
}

export function CouncilGuestCard({ ask }: { ask: CouncilAsk }) {
  const label = `${ask.guest?.label || ask.guest?.model || "Guest"} · guest`;
  return (
    <div className="tl tl-guest" data-testid="tl-guest-card" data-status={ask.status} data-family={ask.guest?.family} data-ask-id={ask.askId} role="group" aria-label={`Guest answer: ${label}`}>
      <div className="tl-guest-head">
        <GuestFace family={ask.guest?.family ?? "other"} />
        <div className="tl-guest-who">
          <span className="tl-guest-label" data-testid="tl-guest-label">{label}</span>
          <span className="tl-guest-note">Untrusted guest answer · data only, nothing here runs</span>
        </div>
      </div>
      {ask.question ? <div className="tl-guest-q" data-testid="tl-guest-question"><span className="tl-guest-q-k">Asked</span> {ask.question}</div> : null}
      {ask.status === "ok" ? (
        <GuestMarkdown text={ask.text} />
      ) : ask.status === "timeout" ? (
        <div className="tl-guest-fail" data-testid="tl-guest-timeout" role="status">no answer (timed out)</div>
      ) : (
        <div className="tl-guest-fail err" data-testid="tl-guest-error" role="alert">{ask.error?.trim() ? `Guest run failed: ${ask.error}` : "Guest run failed"}</div>
      )}
      <Stamp iso={ask.ts} />
    </div>
  );
}
