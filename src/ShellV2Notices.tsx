// Final-mock top bar notices. App still decides when each banner shows and what its buttons do; these chips only change where
// the banners are drawn, so a warning never adds a full-width row under the one top bar.
import { Children, cloneElement, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

type AnyProps = Record<string, unknown> & { children?: ReactNode };

/** The network warning: the chip opens its full text; ✕ stays beside it. Anything but App's exposure banner is returned as is. */
export function ExposureChip({ banner }: { banner: ReactNode }) {
  const panelId = useId();
  if (!isValidElement<AnyProps>(banner) || banner.props.className !== "exposed-network-banner") return <>{banner}</>;
  const kids = Children.toArray(banner.props.children);
  const text = kids.find(kid => isValidElement<AnyProps>(kid) && kid.type === "span");
  const spoken = isValidElement<AnyProps>(text)
    ? (typeof text.props.children === "string" && text.props.children.trim()) || String(text.props.title ?? "")
    : "";
  const address = /EXPOSED ON (.+?)(?: —|: )/.exec(spoken)?.[1];
  const plain = address
    ? `Other devices on your network can open VibeSquad at ${address}. To change this, open Settings, then Team.`
    : spoken;
  const next = kids.map(kid => {
    if (!isValidElement<AnyProps>(kid)) return kid;
    if (kid === text && spoken) {
      return (
        <button key="open" type="button" className="shell-v2-exposure-open" data-testid="exposed-network-open"
          popoverTarget={panelId} title={plain} aria-label={`LAN exposed. Show the full warning: ${plain}`}>LAN exposed</button>
      );
    }
    if (kid.props["data-testid"] === "dismiss-lan-banner-btn") {
      return cloneElement(kid, { title: "Hide this warning", "aria-label": "Hide this warning" });
    }
    return kid;
  });
  return cloneElement(banner, spoken ? { title: plain, "aria-label": plain } : {}, ...next,
    <div key="panel" id={panelId} popover="auto" className="shell-v2-notice-panel" data-testid="exposed-network-details" role="region" aria-label="Network warning">
      <div>{plain}</div>
      <button type="button" className="shell-v2-notice-close" popoverTarget={panelId} popoverTargetAction="hide">Close</button>
    </div>);
}

// Most urgent first: the first match names the chip.
const KINDS: [selector: string, label: string][] = [
  [".daemon-status-pill", "Disconnected"],
  [".read-only-banner", "Read-only"],
  [".config-warning-banner", "Config warning"],
  [".dropped-queued-banner", "Unsent message"],
  [".quota-alert", "Quota alert"],
  [".stale-build-banner[data-unknown='true']", "Build unknown"],
  [".stale-build-banner:not([data-unknown='true'])", "Older build"],
  [".update-available-banner", "Update ready"],
  [".boring-asleep-bar", "Asleep"],
];
const NOTICE = KINDS.map(([selector]) => selector).join(", ");
const readLabels = (body: Element) => KINDS.flatMap(([selector, label]) => Array.from(body.querySelectorAll(selector), () => label));

/** Every other banner, kept mounted with its own text and buttons in a panel behind one chip.
 *  Several banners (quota, runner link) decide inside themselves whether to show, so the chip reads what the panel really holds. */
export function NoticesChip({ children }: { children: ReactNode }) {
  const panelId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [labels, setLabels] = useState<string[]>([]);
  useEffect(() => { setHost(document.body); }, []);
  useLayoutEffect(() => {
    const node = body.current;
    if (!node) return;
    const sync = () => {
      const next = readLabels(node);
      setLabels(current => (current.join("|") === next.join("|") ? current : next));
      const box = panel.current;
      if (!box?.matches(":popover-open")) return;
      if (next.length === 0) {
        box.hidePopover();
        document.querySelector<HTMLElement>("main.boring-main")?.focus({ preventScroll: true });
      } else if (document.activeElement === document.body) {
        box.querySelector<HTMLElement>(".shell-v2-notice-close")?.focus();
      }
    };
    sync();
    const watch = new MutationObserver(sync);
    watch.observe(node, { childList: true, subtree: true });
    return () => watch.disconnect();
  }, [host]);
  // Diagnostics and Usage open under a popover's top layer, so those buttons close the panel. Dismissing one keeps the rest open.
  // Wake project stays open too: a failure is said beside the button, and a success removes the notice.
  const onAction = (event: MouseEvent<HTMLDivElement>) => {
    const button = (event.target as Element).closest("button");
    if (!button?.closest(NOTICE)) return;
    if (button.matches('.quota-alert-dismiss, [data-testid^="dismiss-"], [data-testid^="update-"], [data-testid="boring-asleep-wake-btn"]')) return;
    panel.current?.hidePopover();
  };
  const all = labels.join(", ");
  return (
    <>
      <span className="shell-v2-notice-live" role="alert">{all}</span>
      {labels.length > 0 && (
        <button type="button" className="shell-v2-notice-chip" data-testid="shell-v2-notices" popoverTarget={panelId}
          title={all} aria-label={`${labels[0]}${labels.length > 1 ? ` +${labels.length - 1}` : ""}. Show notices: ${all}`}>
          <span aria-hidden="true">⚠</span><span className="shell-v2-notice-label">{labels[0]}</span>
          {labels.length > 1 && <span>+{labels.length - 1}</span>}
        </button>
      )}
      {/* On <body>, outside the cockpit, so the quota banner renders its plain list and not its own cockpit strip. */}
      {host && createPortal(
        <div id={panelId} ref={panel} popover="auto" className="shell-v2-notice-panel" data-testid="shell-v2-notices-panel" role="region" aria-label="Notices" onClick={onAction}>
          <div ref={body} className="shell-v2-notice-list">{children}</div>
          <button type="button" className="shell-v2-notice-close" popoverTarget={panelId} popoverTargetAction="hide">Close</button>
        </div>, host)}
    </>
  );
}
