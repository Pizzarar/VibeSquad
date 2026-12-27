export const LEAD_FLAG_DEFAULT: number;
export const LEAD_COMPACT_LIFE_CAP: number;
export const COMPACT_OUTCOME_LABEL: string;
export function latestCompactOutcomeFromLog(opts: { leadId: string; teamId: string; laneId?: string; baseHome?: string }): string | null;
export function selfHandoffVerdict(
  lead: any,
  opts?: { reason?: string; force?: boolean; latestCompactOutcome?: string | null; stateUnreadable?: boolean; stateError?: string },
): { refuse: boolean; allowReason?: string; logReason?: string; message?: string };
export function checkLeadSelfHandoff(
  lead: any,
  opts?: { reason?: string; force?: boolean; rootDir?: string; baseHome?: string; readCompactOutcome?: (lead: any) => string | null },
): { refuse: boolean; allowReason?: string; logReason?: string; message?: string };
export const COMPACT_NOTE_COUNT_LABEL: string;
export const COMPACT_NOTE_PENDING_LABEL: string;
export const COMPACT_NOTE_UNKNOWN_WAIT_MS: number;
export const POST_COMPACT_NOTE_MAX_CHARS: number;
export function collectPostCompactRecords(opts: { teamId: string; laneId: string; baseHome?: string; agentId?: string; agentIds?: string[] }): {
  openTasks: Array<{ id: string; kind: string; state?: string; label: string; nextAction?: string }>;
  recentDecisions: Array<{ id?: string; ts: string; type: string; text: string }>;
  unansweredOwnerMessages: Array<{ id: string | null; sourceMsgId: string | null; text: string; pending?: boolean }>;
  unansweredOwnerMessage: { id: string | null; sourceMsgId: string | null; text: string; pending?: boolean } | null;
};
export function collectPostCompactRecordsAsync(opts: {
  teamId: string;
  laneId: string;
  baseHome?: string;
  agentId?: string;
  agentIds?: string[];
  hashCache?: { lookedUp: Set<string>; found: Map<string, string> };
  isStale?: () => boolean;
}): Promise<{
  openTasks: Array<{ id: string; kind: string; state?: string; label: string; nextAction?: string }>;
  recentDecisions: Array<{ id?: string; ts: string; type: string; text: string }>;
  unansweredOwnerMessages: Array<{ id: string | null; sourceMsgId: string | null; text: string; pending?: boolean }>;
  unansweredOwnerMessage: { id: string | null; sourceMsgId: string | null; text: string; pending?: boolean } | null;
  aborted?: boolean;
}>;
export function buildPostCompactNote(opts?: {
  laneId?: string;
  noteId?: string;
  openTasks?: Array<{ id?: string; label?: string; nextAction?: string }>;
  recentDecisions?: Array<{ text?: string }>;
  unansweredOwnerMessages?: Array<{ text?: string }>;
  unansweredOwnerMessage?: { text?: string } | null;
  maxChars?: number;
}): string;
export function checkCompactSummaryMisses(opts?: { summary?: string | null; records?: any }): {
  available: boolean;
  totalChecked: number;
  totalTasks: number;
  totalDecisions: number;
  totalUnanswered: number;
  hasUnanswered: boolean;
  missingCount: number;
  missingTasks: any[];
  missingDecisions: any[];
  missingUnansweredCount: number;
  missingUnansweredList: any[];
  missingUnanswered: boolean;
};
export function compactMissMetric(opts: { id: string; provider?: string; count: number; result: any }): string;
export const LEAD_AUTO_HANDOFF_DEFAULT: number;
export const LEAD_HARD_CAP_DEFAULT: number;
export const LEAD_TURN_HANDOFF_DEFAULT: number;
export const TURN_ROTATION_LABEL: string;
export const STALE_PREDECESSOR_MS: number;
export const SOFT_FLAG_REASON: string;
export const SOFT_FLAG_NUDGE: string;
export const LEGACY_SOFT_FLAG_NUDGE_PREFIX: string;
export function isSoftFlagNudgeText(text: unknown): boolean;
export const HANDOFF_NO_HOLD_LINE: string;
export const RECENT_OWNER_MESSAGES_HEADING: string;
export const RECENT_OWNER_MAX_COUNT: number;
export const RECENT_OWNER_MAX_TOTAL_CHARS: number;
export const RECENT_OWNER_MAX_MESSAGE_CHARS: number;
export function readRecentOwnerMessages(opts?: {
  agentId?: string;
  baseHome?: string;
  events?: any[];
  maxCount?: number;
  maxTotalChars?: number;
  maxMessageChars?: number;
}): { readable: boolean; omittedOlder: boolean; messages: Array<{ ts: unknown; text: string; clipped: boolean }> };
export const WRITE_HANDOFF_PROMPT: string;
export const TAKEOVER_CONFIRM_INSTRUCTION: string;
/** idea-1077: the profile a failed-over agent was meant to run (lead successor or quota respawn). */
export const FAILOVER_FROM_LABEL: string;
/** 12-22 owner Lead 5.6 default: currentShippedLeadModel, plus Opus 5.6 for the stock Lead - Claude row while 5.6 is active and advertised. */
export function currentLeadModel(
  profile: { name?: string; role?: string; provider?: string; model?: string; modeId?: string; thinkingOptionId?: string } | undefined,
  opts?: { profilesPath?: string; caps?: string[]; ignoreDiskCaps?: boolean; cappedProviders?: any; cappedProvidersPath?: string; usageList?: any[]; usageProviders?: any[] },
): string;

export function loadTeamsConfig(rootDir?: string): any;
export function loadLeadThresholds(
  teamIdOrDef?: string | Record<string, any> | null,
  rootDir?: string,
): { flagTokens: number; autoHandoffTokens: number; hardCapTokens: number; turnHandoff: number };
export function resolveTeamAndLane(
  lead: any,
  rootDir?: string,
): { teamId: string; teamName: string; laneId: string; laneName: string; teamDef: any };
export function parseLeadOrd(lead: any): number;
export function leadUsedTokens(lead: any, overrideTokens?: number): number;
export function leadTurns(lead: any, overrideTurns?: number): number;
export function isStalePredecessor(
  lead: any,
  opts?: { now?: number; staleMs?: number },
): boolean;
export function getHandoffPacketPath(teamId: string, laneId: string, baseHome?: string): string;
export function readLaneLogEntries(opts: {
  teamId: string;
  laneId: string;
  sinceIso?: string;
  baseHome?: string;
}): any[];
export function hasRecentWorkerTurn(worker: any, now?: number): boolean;
export function findOpenWorkersForLead(
  agents: any[],
  oldLead: any,
  teamId: string,
  laneId: string,
): any[];
export function synthesizeHandoffPacket(opts: {
  lead: any;
  teamId: string;
  teamName?: string;
  laneId: string;
  laneName?: string;
  openWorkers?: any[];
  rootDir?: string;
  baseHome?: string;
  reason?: string;
}): {
  path: string;
  snapshotPath: string;
  content: string;
  logEntries: any[];
  summaryPath: string;
  summaryContent: string;
  summarySection: { v: number; sha256: string; start: number; end: number } | null;
  openWorkers: any[];
};
export function buildSuccessorPrompt(opts: {
  laneId: string;
  laneName?: string;
  nextOrd: number;
  oldLead: any;
  oldTitle: string;
  trigger: string;
  reason?: string;
  recentOwnerMessages?: { readable: boolean; omittedOlder: boolean; messages: Array<{ ts?: unknown; text: string; clipped?: boolean }> } | null;
  packetPath: string;
  packetContent: string;
  summaryPath: string;
  summaryContent: string;
  latestPlan: string;
  openWorkers?: any[];
  steer?: string;
  leadBoot?: string;
  summarySection?: { sha256: string; start: number; end: number } | null;
  summaryFullPath?: string;
  alreadyRetired?: boolean;
}): string;
export function resolveLeadProfile(
  oldLead: any,
  profilesPath?: string,
  opts?:
    | string
    | { requestedProfile?: string; lane?: string; cappedProviders?: unknown; cappedProvidersPath?: string; usageProviders?: any[]; slots?: unknown },
): { profileName: string; profile: any; spawnCfg: any };
export function createLeadHandoffCoordinator(deps?: Record<string, any>): {
  evaluateLead(lead: any, options?: Record<string, any>): Promise<any>;
  triggerSelfHandoff(leadOrId: any, options?: Record<string, any>): Promise<any>;
  confirmTakeover(successorId: string): Promise<any>;
  spawnSuccessor(opts: Record<string, any>): Promise<any>;
  hasPendingTakeover(successorId: string): boolean;
  getPendingTakeover(successorId: string): any;
  deletedHeartbeats: string[];
  state: {
    flagged150: Set<string>;
    writePrompted250: Set<string>;
    autoHandedOff250: Set<string>;
    turnRotated: Set<string>;
    forced300: Set<string>;
    selfHandedOff: Set<string>;
    pendingTakeover: Map<string, any>;
    confirmedTakeovers: Set<string>;
  };
};
export const AGENT_HANDOFF_TRIGGERS: Readonly<Set<string>>;
export function performLeadHandoffHttp(
  body?: Record<string, any>,
  rootDir?: string,
  opts?: { agentsForTest?: any[]; baseHome?: string; readCompactOutcome?: (lead: any) => string | null },
): Promise<any>;
