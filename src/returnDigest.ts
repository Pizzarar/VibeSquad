export type ReturnPlayable = { noteCount?: number | null; noteCountUnavailable?: boolean } & (
  | { kind: "storybook" | "playtest"; label: string; href: string }
  | {
      kind: "version";
      versionId: string;
      label: string;
      status: string;
      createdAt: string;
      href: string | null;
      /** Known only while the build is a branch's own running preview. */
      branch?: string | null; commit?: string; fixes?: string[];
      reviewPosition: Record<string, unknown> | null;
      contextRefs: string[];
      evidence: { evidenceId: string; kind: string; summary: string | null; uri: string | null }[];
      verdicts: ReturnVerdict[];
      rejectHistory: ReturnVerdict[];
    });

type ReturnVerdict = { judgmentId: string; objectRef?: string; kind: string; status: string; note: string | null };

export type ReturnProject = {
  projectId: string;
  name: string;
  playable: ReturnPlayable[];
  changes: { plan: string | null; entries: { kind: "pass" | "merge"; at: string; text: string }[] }[];
  decisions: { openCount: number; recentCount: number };
  status: {
    posture: "push" | "maintain" | "park" | null;
    asleep: boolean;
    held: boolean;
    blockedCount: number;
    running?: boolean;
    keptBuildingOvernight?: boolean;
    budgetTracked: boolean;
    /** Display text for live scheduler spend and caps, or the untracked status. */
    budget: string;
    stoppedAtBudget: boolean | null;
  };
};

export type ReturnRegistryFault = { kind: "registry-fault"; code: string; collisions: string[]; title: string; text: string };

export type ReturnDigest = {
  since: string; generatedAt: string; studioBudget: string | null;
  /** One card for a whole-registry fault (case-colliding Squad/lane ids); null when the registry is clean. */
  registryFault?: ReturnRegistryFault | null;
  /** Present when inbox.json could not be read and playtest note counts are unavailable. */
  inboxWarning?: string | null;
  projects: ReturnProject[];
};

export async function fetchReturnDigest({ since, project, portfolio, signal }: {
  since?: string | null;
  project?: string;
  signal?: AbortSignal;
  portfolio?: boolean;
} = {}): Promise<ReturnDigest> {
  const params = new URLSearchParams();
  if (since) params.set("since", since);
  if (project) params.set("project", project);
  if (portfolio) params.set("portfolio", "1");
  const response = await fetch(`/__vibesquad/return${params.size ? `?${params}` : ""}`, {
    signal, headers: { accept: "application/json" }, cache: "no-store",
  });
  if (!response.ok) throw new Error(`Return digest failed (${response.status})`);
  return response.json();
}

function watermarkKey(owner: string, project: string) {
  return `vs.return.lastSeenAt.${encodeURIComponent(owner)}:${encodeURIComponent(project.toLowerCase())}`;
}

export function readReturnLastSeenAt(owner: string, project: string): string | null {
  try {
    const value = localStorage.getItem(watermarkKey(owner, project));
    return value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
  } catch {
    return null;
  }
}

export function writeReturnLastSeenAt(owner: string, project: string, at: string): boolean {
  if (!Number.isFinite(Date.parse(at))) return false;
  try {
    const previous = readReturnLastSeenAt(owner, project);
    if (!previous || Date.parse(at) > Date.parse(previous)) {
      localStorage.setItem(watermarkKey(owner, project), new Date(at).toISOString());
    }
    return true;
  } catch {
    return false;
  }
}
