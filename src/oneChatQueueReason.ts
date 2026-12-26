// One Chat delivery-wait explanation (idea-3072): pure helpers for Composer.
// Only shown for actual delivery waits (queuedItems.length > 0). Work-level waits live on commitments.

export type QueueWaitAgent = {
  status?: string;
  title?: string | null;
  openToolName?: string | null;
  openToolSince?: number | null;
  queued?: { ahead?: number } | null;
  activeTurn?: { turnId?: string; startedAt?: string | null } | null;
  restarting?: boolean;
  disconnected?: boolean;
};

export type OneChatSteerEffect = "interrupt" | "note" | "new";

export const ONE_CHAT_STEER_EFFECT_COPY: Record<OneChatSteerEffect, string> = {
  interrupt: "Interrupts the current turn/build and steers right now",
  note: "Adds a note to the current turn without stopping it",
  new: "Starts a separate new commitment immediately",
};

export type OneChatQueuedItem = {
  text: string;
  waitReason?: string | null;
  waitNext?: string | null;
  steerEffect?: OneChatSteerEffect | string | null;
  deliveryBlocked?: boolean;
};

export type QueueWaitItem = OneChatQueuedItem;

export type QueueWaitOptions = {
  targetName?: string | null;
  restarting?: boolean;
  disconnected?: boolean;
};

export type QueueWaitExplanation = {
  why: string;
  next: string;
  steerEffect: string;
  canSteerNow: boolean;
};

function clean(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Translate locked server steerEffect enum values into owner-language copy; preserve custom free text. */
export function formatSteerEffect(value: string | null | undefined): string {
  const cleaned = clean(value);
  if (!cleaned) return "";
  if (cleaned === "interrupt" || cleaned === "note" || cleaned === "new") {
    return ONE_CHAT_STEER_EFFECT_COPY[cleaned];
  }
  return cleaned;
}

function resolveTarget(agent: QueueWaitAgent, opts?: QueueWaitOptions): string {
  return clean(opts?.targetName) || clean(agent.title);
}

/**
 * Derive a concrete, truthful delivery-wait explanation for queued composer messages.
 * Returns null when nothing is queued (no delivery wait).
 */
export function describeQueueWait(
  agent: QueueWaitAgent,
  queuedItems: readonly QueueWaitItem[] | undefined | null,
  opts?: QueueWaitOptions,
): QueueWaitExplanation | null {
  if (!queuedItems || queuedItems.length === 0) return null;

  const target = resolveTarget(agent, opts);
  const serverReason = queuedItems.map((q) => clean(q.waitReason)).find(Boolean) ?? "";
  const serverNext = queuedItems.map((q) => clean(q.waitNext)).find(Boolean) ?? "";
  const serverSteer = queuedItems.map((q) => clean(q.steerEffect)).find(Boolean) ?? "";

  const restarting = Boolean(opts?.restarting || agent.restarting || agent.status === "initializing");
  const disconnected = Boolean(opts?.disconnected || agent.disconnected);
  const ahead = typeof agent.queued?.ahead === "number" && agent.queued.ahead > 0 ? agent.queued.ahead : 0;
  const openTool = clean(agent.openToolName);
  const running = agent.status === "running" || Boolean(agent.activeTurn);

  const allExplicitlyUnblocked = queuedItems.every((q) => q.deliveryBlocked === false);
  const hasBlockingState = restarting || disconnected || ahead > 0 || Boolean(openTool) || running;
  if (allExplicitlyUnblocked && !hasBlockingState) return null;

  let why: string;
  if (serverReason) {
    why = serverReason;
  } else if (restarting) {
    why = target ? `Waiting for ${target} to finish restarting` : "Waiting for the agent to finish restarting";
  } else if (disconnected) {
    why = "Waiting for the connection to reconnect";
  } else if (ahead > 0) {
    why = `Waiting behind ${ahead} earlier ${ahead === 1 ? "turn" : "turns"}`;
  } else if (openTool) {
    why = target
      ? `Waiting for ${openTool} to finish on ${target}`
      : `Waiting for ${openTool} to finish`;
  } else if (running) {
    why = target
      ? `Waiting for ${target}'s current turn to finish`
      : "Waiting for the current turn to finish";
  } else {
    why = "Waiting to send (exact reason unknown right now)";
  }

  let next: string;
  if (serverNext) {
    next = serverNext;
  } else if (restarting) {
    next = "Sends automatically once it is back online";
  } else if (disconnected) {
    next = "Sends automatically once reconnected";
  } else if (ahead > 0) {
    next = "Sends automatically when a turn slot opens";
  } else if (running || openTool) {
    next = "Sends automatically when this turn finishes";
  } else {
    next = "Sends automatically when the chat is ready";
  }

  const canSteerNow = !restarting && !disconnected;
  let steerEffect: string;
  if (serverSteer) {
    steerEffect = formatSteerEffect(serverSteer);
  } else if (restarting || disconnected) {
    steerEffect = "Waits until the session is back online before steering";
  } else if (openTool) {
    steerEffect = `Interrupts ${openTool} and steers the current turn right now`;
  } else if (running) {
    steerEffect = "Interrupts and steers the current turn right now instead of waiting";
  } else {
    steerEffect = "Tries to send right now instead of waiting";
  }

  return { why, next, steerEffect, canSteerNow };
}

/**
 * Tooltip for the Composer send button (BoringComposerBar `sendTitle`).
 * Reflects the truthful delivery-wait or live turn state when busy; undefined when idle and unqueued.
 */
export function composerSendTitle(
  agent: QueueWaitAgent,
  queuedItems: readonly QueueWaitItem[] | undefined | null,
  opts?: QueueWaitOptions,
): string | undefined {
  const wait = describeQueueWait(agent, queuedItems, opts);
  if (wait) {
    return `${wait.why}. ${wait.next}. Send this now: ${wait.steerEffect}`;
  }
  const restarting = Boolean(opts?.restarting || agent.restarting || agent.status === "initializing");
  const disconnected = Boolean(opts?.disconnected || agent.disconnected);
  const ahead = typeof agent.queued?.ahead === "number" && agent.queued.ahead > 0 ? agent.queued.ahead : 0;
  const openTool = clean(agent.openToolName);
  const target = resolveTarget(agent, opts);

  if (restarting) {
    return target
      ? `Queues until ${target} finishes restarting`
      : "Queues until the agent finishes restarting";
  }
  if (disconnected) {
    return "Queues until the connection reconnects";
  }
  if (ahead > 0) {
    return `Queues behind ${ahead} earlier ${ahead === 1 ? "turn" : "turns"}`;
  }
  if (agent.status === "running") {
    if (openTool) {
      return `Queues behind ${openTool} (or click Send this now to steer immediately)`;
    }
    return target
      ? `Queues behind ${target}'s current turn (or click Send this now to steer immediately)`
      : "Queues behind the current turn (or click Send this now to steer immediately)";
  }
  return undefined;
}
