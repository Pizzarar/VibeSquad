export type InboxScope = "art" | "mechanic" | "plugin" | "UI" | "infra" | "docs" | "other";
export type InboxCardType = "bug" | "pref" | "owner-confirm";
export type InboxStatus = "parked" | "handed-off" | "archived" | "accepted" | "rejected";

export interface InboxCard {
  id: string;
  text: string;
  title: string;
  teamId: string;
  laneId: string;
  scope: InboxScope;
  relatedCardId?: string | null;
  relatedReason?: string | null;
  mergedFromIds?: string[];
  status: InboxStatus;
  parkedAt?: string;
  parkUntil?: string;
  /** UTC start of an accepted card's idle-dispatch hold. Released by newer lane-log evidence. */
  evidenceWaitAt?: string;
  ownerPrinciple?: boolean;
  topicAgentId?: string | null;
  deliveredTo?: string | null;
  deliveredLane?: string | null;
  deliveredToTitle?: string | null;
  deliveredAt?: string | null;
  summaryNote?: string | null;
  source?: string;
  cardType?: InboxCardType;
  mergedTyped?: { id: string; cardType: InboxCardType; payload: Record<string, unknown> }[];
  payload?: Record<string, unknown>;
  movedFrom?: { cardId: string; teamId: string; laneId?: string; movedBy: string; movedAt: string; reason?: string };
  movedTo?: { cardId: string; teamId: string; teamName?: string; movedBy: string; movedAt: string; reason?: string };
  createdAt: string;
  updatedAt: string;
}

export const INBOX_SCOPES: InboxScope[];
export const INBOX_LANES: string[];
export const INBOX_CARD_TYPES: InboxCardType[];
export function normalizeCardType(body?: { cardType?: unknown; payload?: unknown }): { cardType?: InboxCardType; payload?: Record<string, unknown> };
export const INBOX_STATUSES: InboxStatus[];
export function isOpenInboxCard(card: { status?: string } | null | undefined): boolean;
export function significantTokenOverlap(textA: string, textB: string): { shared: number; jaccard: number };

export function getInboxPath(baseHome?: string): string;
export function loadTeamsForInbox(rootDir?: string): any[];
export function readInboxCards(baseHome?: string): InboxCard[];
export function writeInboxCards(cards: InboxCard[], baseHome?: string): InboxCard[];
export function extractSignificantTokens(text: string): string[];
export function buildConciseTitle(rawText: string): string;
export function teamIdForLane(laneId: string, rawText?: string, teams?: any[]): string;
export function sortIdeaCard(
  rawText: string,
  existingCards?: InboxCard[],
  teams?: any[],
): {
  title: string;
  teamId: string;
  laneId: string;
  scope: InboxScope;
  relatedCardId: string | null;
  relatedReason: string | null;
  matchedDomain: boolean;
};
export function splitIdeaDump(input: string | string[], splitDump?: boolean): string[];
export function matchesTeamFilter(card: InboxCard, teamFilter: string, teams?: any[]): boolean;
export function parkedByTriage(card: { status?: string; parkedAt?: string }): boolean;
export function parkUntilMs(raw: unknown): number;
export function parseParkUntil(raw: unknown, nowMs?: number): { value: string; ms: number };
export function reopenParkedCard(card: { status?: string; parkedAt?: string; parkUntil?: string; text?: string }, opts: { date: string; reason: string }): boolean;
export function reopenDueParkedCards(opts?: { baseHome?: string; nowMs?: number }): Promise<{ reopenedIds: string[] }>;
export function listInboxCards(
  filter?: { teamId?: string; team?: string; laneId?: string; lane?: string; status?: string; cardType?: string; requestId?: string; baseHome?: string },
  rootDir?: string,
): InboxCard[];
export function addInboxCards(
  body: {
    text?: string;
    ideas?: string[];
    teamId?: string;
    defaultLaneId?: string;
    laneId?: string;
    source?: string;
    splitDump?: boolean;
    cardType?: InboxCardType | string;
    payload?: Record<string, unknown>;
    ownerPrinciple?: boolean;
    baseHome?: string;
  },
  rootDir?: string,
): {
  ok: true;
  added: InboxCard[];
  cards: InboxCard[];
  summary: string;
};
export function triageInboxCards(
  body: {
    action: "merge" | "bounce" | "update" | "delete" | "archive";
    targetId?: string;
    sourceIds?: string[];
    sourceId?: string;
    cardId?: string;
    teamId?: string;
    laneId?: string;
    lane?: string;
    scope?: InboxScope;
    patch?: Partial<InboxCard> & { waitForEvidence?: true };
    archive?: boolean;
    baseHome?: string;
  },
  rootDir?: string,
): {
  ok: true;
  action: string;
  card: InboxCard;
  mergedIds?: string[];
  cards: InboxCard[];
};
export function sendInboxCard(
  body: { cardId: string; baseHome?: string; agentClient?: any },
  rootDir?: string,
): Promise<{ ok: true; already: boolean; card: InboxCard; cards: InboxCard[]; agentId?: string; lane?: string }>;
/** Server-process variants: wait for the inbox lock without blocking the event loop (idea-227). */
export function addInboxCardsAsync(
  body: Parameters<typeof addInboxCards>[0],
  rootDir?: string,
  scope?: { teamId?: string; laneId?: string; source?: string; meta?: Record<string, unknown> },
): Promise<ReturnType<typeof addInboxCards>>;
export function triageInboxCardsAsync(body: Parameters<typeof triageInboxCards>[0], rootDir?: string): Promise<ReturnType<typeof triageInboxCards>>;
