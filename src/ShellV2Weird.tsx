import { useSyncExternalStore } from "react";
import { FOREHEAD_OVERLAYS, MASCOT_FOREHEAD, mascotFile, mascotSrcSet, overlayFile, type MascotRole, type MascotState } from "./shellV2WeirdAssets";
import { PLAIN_EVENT, readPlain, writePlain } from "./shellV2Logic";

/** Mascot slot (40x40 + 24px "+N" box). Art is aria-hidden; "+N" is read-layer text outside the art box. */
export function MascotBadge({ role, state, more }: { role: MascotRole; state?: MascotState; more?: number }) {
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
    {!!more && more > 0 && <span className="shell-v2-slot-mascot-more-text" data-testid="shell-v2-mascot-more">+{more}</span>}
  </>;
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
