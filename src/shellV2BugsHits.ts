// The inbox owns the report history. Try only signals when a confirmed send makes it stale.
const changes = new EventTarget();

export function notifyBugsHits(projectId: string) {
  changes.dispatchEvent(new Event(projectId.toLowerCase()));
}

export function subscribeBugsHits(projectId: string, refresh: () => void) {
  const event = projectId.toLowerCase();
  changes.addEventListener(event, refresh);
  return () => changes.removeEventListener(event, refresh);
}

type InboxReport = {
  id?: string;
  teamId?: string;
  source?: string;
  status?: string;
  intent?: string;
  text?: string;
  title?: string;
  createdAt?: string;
  telemetry?: { buildId?: string; versionId?: string; buildHash?: string };
};

export type BugsHits = {
  hits: { id: string; title: string; createdAt: string; buildTag: string }[];
  more: number;
};

export async function fetchBugsHits(projectId: string, signal: AbortSignal, request = fetch): Promise<BugsHits> {
  const query = new URLSearchParams({ teamId: projectId });
  const response = await request(`/__vibesquad/inbox?${query}`, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("Could not load preview hits.");
  const result: { ok?: boolean; cards?: (InboxReport | null)[] } | null = await response.json();
  if (result?.ok !== true || !Array.isArray(result.cards)) throw new Error("Could not load preview hits.");

  const project = projectId.toLowerCase();
  const hits: BugsHits["hits"] = [];
  for (const card of result.cards) {
    // Intake stamps these sources when it parks the report on the project's Bugs lane.
    if (card?.teamId?.toLowerCase() !== project || card.intent !== "apply"
      || card.status === "archived" || card.status === "rejected"
      || (card.source !== "owner-playtest" && card.source !== "alpha-tester")
      || !card.id || !card.createdAt || !Number.isFinite(Date.parse(card.createdAt))) continue;
    const buildTag = card.telemetry?.buildId || card.telemetry?.versionId || card.telemetry?.buildHash;
    if (!buildTag) continue;
    // The first line is the intake's author stamp. Use the first line of the report itself for the title.
    const title = card.text?.split(/\r?\n/, 2)[1]?.trim() || card.title || "Preview hit";
    hits.push({ id: card.id, title, createdAt: card.createdAt, buildTag });
  }
  hits.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return { hits: hits.slice(0, 5), more: Math.max(0, hits.length - 5) };
}
