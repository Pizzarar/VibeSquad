export type TaskCompletion = {
  scope?: "milestone" | "feature" | "project";
  outcomes: { title: string; detail: string }[];
};

export function taskCommit(value: unknown): string | undefined;
export function parseTaskCompletion(value: unknown): TaskCompletion | undefined;
