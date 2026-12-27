export interface GitExecResult {
  ok: boolean;
  out: string;
  code: number | null;
}
export interface GitExecOptions {
  maxBuffer?: number;
  input?: string;
  env?: NodeJS.ProcessEnv;
}
export function gitExecOffLoop(cwd: string, args: string[], timeoutMs: number, opts?: GitExecOptions): Promise<GitExecResult>;
export const gitSpawnStats: { workerSpawns: number };
export function _resetGitSpawn(): void;
