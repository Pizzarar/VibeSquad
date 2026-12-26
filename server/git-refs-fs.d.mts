export interface GitDirs {
  gitDir: string;
  commonDir: string;
}
export type GitCheckoutKindResult =
  | { kind: "main-checkout"; repoRoot: string; gitDir: string; commonDir: string }
  | { kind: "worktree"; repoRoot: string; worktreeRoot: string; gitDir: string; commonDir: string }
  | { kind: "non-git" };
export function gitDirsFs(cwd: string | undefined | null, opts?: { env?: NodeJS.ProcessEnv }): Promise<GitDirs | null>;
export function gitCheckoutKind(
  cwd: string | undefined | null,
  opts?: { git?: (dir: string, args: string[]) => Promise<string | null> },
): Promise<GitCheckoutKindResult>;
export function isManagedScratchCheckout(cwd: string, checkout: GitCheckoutKindResult, root?: string): Promise<boolean>;
export const MISSING: Set<string>;
export function safeRefName(name: string): boolean;
export function parsePackedRefs(text: string): Map<string, string>;
export function readHeadFs(dirs: GitDirs | null): Promise<{ branch: string; sha?: undefined } | { sha: string; branch?: undefined } | null>;
export function resolveRefsFs(dirs: GitDirs | null, refs: string[]): Promise<Map<string, string> | null>;
