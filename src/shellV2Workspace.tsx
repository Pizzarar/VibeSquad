import { useSyncExternalStore, type ReactNode } from "react";

const workspaceQuery = "(min-width: 768px)";
const workspaceFits = () => window.matchMedia?.(workspaceQuery)?.matches ?? false;

function subscribeViewport(notify: () => void) {
  const query = window.matchMedia?.(workspaceQuery);
  query?.addEventListener("change", notify);
  return () => query?.removeEventListener("change", notify);
}

export function useShellV2Workspace() {
  return useSyncExternalStore(subscribeViewport, workspaceFits, () => false);
}

export function WorkspaceVignette() {
  return <span className="shell-v2-slot-vignette" data-weird-slot="vignette" data-vignette="door" aria-hidden="true" />;
}

export function WorkspaceEmpty({ children }: { children: ReactNode }) {
  return <div className="shell-v2-workspace-empty"><WorkspaceVignette /><p>{children}</p></div>;
}
