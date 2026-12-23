import { useSyncExternalStore } from "react";
import { FOREHEAD_OVERLAYS, MASCOT_FOREHEAD, mascotFile, mascotSrcSet, overlayFile, type MascotRole, type MascotState } from "./shellV2WeirdAssets";
import { STAMP_TEXT, type Stamp } from "./shellV2Stamp";
import { PLAIN_EVENT, readPlain, writePlain } from "./shellV2Logic";

/** Mascot slot (40x40 + 24px "+N" box). Art is aria-hidden; "+N" is read-layer text outside the art box, and `moreLabel` says what it counts. */
export function MascotBadge({ role, state, more, moreLabel }: { role: MascotRole; state?: MascotState; more?: number; moreLabel?: string }) {
  const [fx, fy] = state && FOREHEAD_OVERLAYS.includes(state) ? MASCOT_FOREHEAD[role] : [0, 0];
  const img = (mode: "dark" | "light", src: (x2: boolean) => string, cls: string, style?: React.CSSProperties) =>
    <img className={`shell-v2-weird-img ${cls}`} data-mode={mode} srcSet={mascotSrcSet(src)} src={src(false)} alt="" width={40} height={40} style={style} draggable={false} />;
  return <>
    <span className="shell-v2-slot-mascot" data-weird-slot="mascot" data-role={role} data-state={state} aria-hidden="true">
      {(["dark", "light"] as const).map(mode => <span key={mode} className="shell-v2-mascot-mode" data-mode={mode}>
        {img(mode, x2 => mascotFile(role, mode, x2), "shell-v2-mascot-body")}
        {state && img(mode, x2 => overlayFile(state, mode, x2), "shell-v2-mascot-overlay", { left: fx * 2, top: fy * 2 })}
      </span>)}
    </span>
    {!!more && more > 0 && <span className="shell-v2-slot-mascot-more-text" data-testid="shell-v2-mascot-more"
      title={moreLabel} role={moreLabel ? "img" : undefined} aria-label={moreLabel}>+{more}</span>}
  </>;
}

/** 6px chrome strip. The pole moves only for confirmed running agents; needs-you repeats the Needs you count beside it. */
export function ChromeStrip({ active, needsYou }: { active: boolean; needsYou: boolean }) {
  return <span className="shell-v2-slot-chrome" data-weird-slot="chrome" data-active={active || undefined}
    data-state={needsYou ? "needs-you" : undefined} aria-hidden="true" />;
}

/** The stamp art beside the words it repeats. `text` replaces the default words when the card already has its own sentence. */
export function StampRow({ stamp, text = STAMP_TEXT[stamp] }: { stamp: Stamp; text?: string }) {
  return <div className="shell-v2-stamp-row" data-testid="shell-v2-stamp-row">
    <span className="shell-v2-stamp-text">{text}</span>
    <span className="shell-v2-slot-stamp" data-weird-slot="stamp" data-stamp={stamp} aria-hidden="true" />
  </div>;
}

function subscribePlain(notify: () => void) {
  window.addEventListener(PLAIN_EVENT, notify);
  window.addEventListener("storage", notify);
  return () => { window.removeEventListener(PLAIN_EVENT, notify); window.removeEventListener("storage", notify); };
}

/** One-tap plain mode toggle (flips vs.plain; U3 mirrors it onto html[data-plain]). */
export function PlainToggle() {
  const plain = useSyncExternalStore(subscribePlain, readPlain, () => false);
  return <button type="button" className="shell-v2-link shell-v2-plain-toggle" data-testid="shell-v2-plain-toggle" aria-pressed={plain}
    title={plain ? "Plain mode on: decorations hidden" : "Plain mode off: decorations shown"} onClick={() => writePlain(!plain)}>Plain</button>;
}
