export interface StoreOptions {
  /** Both options designate the VIBESQUAD_HOME root. homeDir takes precedence. */
  homeDir?: string;
  baseDir?: string;
  /** C1 H4: managed bases registerVersion may hash an artifact under (default: managed scratch + worktree sanctuary).
   * Review M1: only `<base>/<project>` (case-insensitive folder match) is allowed, never another Squad's folder. */
  artifactRoots?: string[];
}

export interface PlayableVersion {
  versionId: string;
  project: string;
  commit: string;
  branch: string | null;
  label: string | null;
  kind: "worktree" | "artifact" | "ref";
  runnablePath: string | null;
  launchScript: string | null;
  createdAt: string;
  createdBy: string | null;
  protectedBy: string[];
  lastPlayedAt: string | null;
  status: "ready" | "pruned" | "missing";
  meta: Record<string, unknown>;
  /** C1: SHA-256 of the built artifact at registration (null: not an artifact build, or unreadable; absent on old records). */
  artifactHash?: string | null;
}

export type RegisterVersionInput = Pick<PlayableVersion, "project" | "commit" | "kind">
  & Partial<Pick<PlayableVersion, "versionId" | "branch" | "label" | "runnablePath" | "launchScript" | "createdBy" | "meta" | "artifactHash">>;

export interface JudgingSession {
  pinnedVersionId: string | null;
  pinnedAt: string | null;
  pinnedTryOpId?: string | null;
  pinnedTryKey?: string | null;
  previousPinnedVersionId?: string | null;
  lastPlayedVersionId: string | null;
  lastPlayedAt: string | null;
  incomingVersionIds: string[];
  reviewPosition: ReviewPosition | null;
  contextRefs: string[];
  parked: {
    active: boolean;
    parkedAt: string | null;
    resumedAt: string | null;
    protectedVersionIds: string[];
  };
}

export interface ReviewPosition {
  objectRef?: string | null;
  evidenceId?: string | null;
  promiseRef?: string | null;
  cursor?: string | null;
  note?: string | null;
  updatedAt: string;
}

export interface ReviewUpdate {
  reviewPosition?: Partial<ReviewPosition> | null;
  contextRefs?: string[];
}

export interface PruneOptions {
  keepUnprotected?: number;
  apply?: boolean;
}

export interface PruneSummary {
  applied: boolean;
  keepUnprotected: number;
  /** Candidate IDs on dry run, newly pruned IDs on apply. */
  pruned: string[];
  keptUnprotected: string[];
  keptProtected: string[];
}

export function isValidProjectSlug(project: unknown): project is string;
export function isValidCommit(commit: unknown): commit is string;
export function isValidVersionId(id: unknown): id is string;
export function isProtectedVersion(version: PlayableVersion, session: JudgingSession): boolean;

export function registerVersion(input: RegisterVersionInput, opts?: StoreOptions): Promise<PlayableVersion>;
export interface VersionHistory {
  versions: PlayableVersion[];
  session: JudgingSession;
}
/** Newest registration first, including pruned records, with the judging session. */
export function getVersionHistory(project: string, opts?: StoreOptions): VersionHistory;
/** Newest registration first, including pruned records. */
export function listVersions(project: string, opts?: StoreOptions): PlayableVersion[];
export function getVersion(project: string, versionId: string, opts?: StoreOptions): PlayableVersion | null;
export function getJudgingSession(project: string, opts?: StoreOptions): JudgingSession;
export function pinJudgingSession(project: string, versionId: string, opts?: StoreOptions): Promise<JudgingSession>;
export function pinJudgingSessionGuarded(
  project: string,
  versionId: string,
  opts?: StoreOptions & {
    guard?: (version: PlayableVersion) => void | Promise<void>;
    wrap?: <T>(run: () => Promise<T>) => Promise<T>;
    tryOpId?: string | null;
    tryKey?: string | null;
  },
): Promise<{ session: JudgingSession; previousPinnedVersionId: string | null; version: PlayableVersion; tryOpId: string }>;
export function restoreJudgingPinIfMatch(
  project: string,
  input?: {
    previousVersionId?: string | null;
    expectedVersionId?: string | null;
    expectedTryOpId?: string | null;
    matchVersion?: (version: PlayableVersion) => boolean;
    guard?: (session: JudgingSession) => boolean;
  },
  opts?: StoreOptions,
): Promise<{ session: JudgingSession; pinRestored: boolean; restoredVersionId: string | null }>;
export function unpinJudgingSession(project: string, opts?: StoreOptions): Promise<JudgingSession>;
export function markVersionPlayed(project: string, versionId: string, opts?: StoreOptions): Promise<JudgingSession>;
export function protectVersion(project: string, versionId: string, ref: string, opts?: StoreOptions): Promise<PlayableVersion>;
export function unprotectVersion(project: string, versionId: string, ref: string, opts?: StoreOptions): Promise<PlayableVersion>;
export function pruneVersions(project: string, options?: PruneOptions, opts?: StoreOptions): Promise<PruneSummary>;
export function updateReviewPosition(project: string, input?: ReviewUpdate, opts?: StoreOptions): Promise<JudgingSession>;
export function parkJudgingSession(project: string, input?: ReviewUpdate & { extraVersionIds?: string[] }, opts?: StoreOptions): Promise<JudgingSession>;
export function resumeJudgingSession(project: string, opts?: StoreOptions): Promise<Omit<JudgingSession, "pinnedAt" | "lastPlayedAt">>;

export function defaultArtifactRoots(): string[];
export function squadArtifactRoots(project: string, bases?: string[]): string[];
export function hashArtifact(target: string | null | undefined, opts?: { roots?: string[]; onDirDone?: ((dir: string) => void) | null }): string | null;
