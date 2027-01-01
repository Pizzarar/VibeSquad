export function createAgentClient(rootDir?: string): any;
export function readBrainstormSummary(laneRaw: string, rootDir?: string): { laneId: string; path: string; fullPath: string; content: string };
export function writeBrainstormSummary(laneRaw: string, content: string, rootDir?: string): { laneId: string; path: string; fullPath: string; content: string };
export function laneWorkingDir(teamId: string, laneId: string, rootDir?: string): string | null;
export function findNewestPlanFile(cwd?: string, rootDir?: string): string;
export function appendVsLogEntry(opts: {
  teamId?: string;
  laneId?: string;
  agent?: string;
  type?: string;
  text: string;
  refs?: string[];
  plan?: string;
  pass?: boolean;
  verdict?: { reviewer: string; line: string } & Partial<import("./verdict.mjs").AttestedVerdict> | null;
  summary?: string;
  decides?: string;
  do?: string;
  alt?: string[];
  kind?: string;
  gate?: string;
  cardType?: string;
  slot?: string;
  replaces?: string;
  askNonce?: string;
  action?: { verb: string; args: Record<string, unknown> };
  actionAudit?: { verb: string; targets: unknown[]; hash: string } & (
    { status: "started" } | { status: "completed" | "failed" | "retryable"; result: unknown }
  );
  actionRefusal?: { verb: string | null; cardId: string | null; code: string; caller: string };
  closes?: string[];
  duplicateOf?: string;
  supersededBy?: string;
  closeReason?: string;
  chatFyi?: boolean;
}, storage?: { homeDir?: string }): { entry: any; path: string; teamLogPath: string; deduped?: boolean; skipped?: boolean };
export function buildBrainstormInitialPrompt(opts: { laneId: string; laneUpper: string; summaryContent: string; latestPlan: string; pendingPrompt?: string }): string;
export function authorizeBuddyRestartRequest(body: any, rootDir?: string): Promise<void>;
export function performBrainstormRestart(body: any, rootDir?: string): Promise<any>;
