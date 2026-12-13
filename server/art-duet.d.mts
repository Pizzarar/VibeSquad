export const ART_DUET: Readonly<Record<string, string>>;
export const ART_PAINTERS: ReadonlySet<string>;
export function isLiveDuetMember(agent: { archivedAt?: string | null; status: string }): boolean;
export function normalizeDuetJob(job: unknown): string;
export function isDuetDirector(labels: unknown): boolean;
export function liveDuetPainterOf(director: unknown, agents: readonly unknown[]): string | null;
