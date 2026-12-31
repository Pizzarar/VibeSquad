// Pure helpers for classifying Storybook breaks into data-backed inline fixes vs code-level lane items,
// building validated author payloads, and grouping breaks cleanly for the Story Map rail and Quests views.
import { cleanTodo, type EntityIndex, type SbEntity, type SbFinding } from "./storybookLogic.ts";
import type { AuthorDisplayMeta, AuthorPayload } from "./storybookMarksLogic.ts";

export type QuestFixField =
  | "task.item_id"
  | "task.enemy_id"
  | "task.location"
  | "task.room"
  | "task.skill"
  | "task.qty"
  | "task.level";

export type LocationFixField = "enemy_pool.add" | "boss.enemy_id";
export type BreakFixField = QuestFixField | LocationFixField;

export type BreakFixOption = {
  value: string;
  label: string;
  hint?: string;
};

export type BreakFixPlan =
  | {
      kind: "fixable";
      fixKey: string;
      summary: string;
      target: "quest_step" | "location";
      trader?: string;
      stepId?: string;
      locationId?: string;
      field: BreakFixField;
      fieldLabel: string;
      currentValue: string;
      /** Exact JSON value sent as expectedValue for stale-edit checking (undefined when not applicable, e.g. array add). */
      expectedValue?: string | number | null;
      inputKind: "select" | "int";
      options: BreakFixOption[];
      suggestedValue: string;
      min?: number;
      max?: number;
      capNote?: string;
    }
  | {
      kind: "code";
      reason: string;
    };

export type BreakLike = {
  id: string;
  title: string;
  desc: string;
  raw?: string;
  nodeId: string | null;
  entity: SbEntity | null;
  check: string | null;
  severity: "error" | "warn" | "info";
  fix?: BreakFixPlan;
};

const MAX_QTY = 1_000_000;
const MAX_LEVEL = 10_000;

const words = (s: string) => s.replace(/_/g, " ");
const nameOf = (e: SbEntity | null | undefined, fallback: string) => (e ? cleanTodo(e.display) || fallback : words(fallback));

function locRosterIds(loc: SbEntity | null | undefined): Set<string> {
  const set = new Set<string>();
  const pool = Array.isArray(loc?.data?.enemy_pool) ? loc!.data.enemy_pool : [];
  for (const p of pool) if (p?.id) set.add(String(p.id));
  if (loc?.data?.boss?.enemy_id) set.add(String(loc.data.boss.enemy_id));
  return set;
}

function sortedOptions(entities: SbEntity[], hintFn?: (e: SbEntity) => string | undefined, rankFn?: (e: SbEntity) => number): BreakFixOption[] {
  return [...entities]
    .sort((a, b) => {
      const ra = rankFn ? rankFn(a) : 0;
      const rb = rankFn ? rankFn(b) : 0;
      if (ra !== rb) return ra - rb;
      return nameOf(a, a.id).localeCompare(nameOf(b, b.id));
    })
    .map((e) => {
      const hint = hintFn ? hintFn(e) : undefined;
      return {
        value: e.id,
        label: nameOf(e, e.id),
        ...(hint ? { hint } : {}),
      };
    });
}

const DANGLING_FIELD_MAP: Record<string, { field: QuestFixField; fieldLabel: string; noun: string; taskTypes: string[] }> = {
  item: { field: "task.item_id", fieldLabel: "Item", noun: "item", taskTypes: ["deliver"] },
  enemy: { field: "task.enemy_id", fieldLabel: "Enemy", noun: "enemy", taskTypes: ["kill"] },
  location: { field: "task.location", fieldLabel: "Location", noun: "location", taskTypes: ["kill", "extract"] },
  room: { field: "task.room", fieldLabel: "Room", noun: "room", taskTypes: ["reach"] },
  skill: { field: "task.skill", fieldLabel: "Skill", noun: "skill", taskTypes: ["reach"] },
};

const CODE_REASON_BY_CHECK: Record<string, string> = {
  "#1": "This broken link lives outside quest steps, so it needs a code or multi-file change in a lane.",
  "#2": "This enemy does not spawn on any map yet, so spawn tables need to be updated in a lane.",
  "#3": "Design notes disagree with the game files; update the note or game logic in a lane.",
  "#4": "Voice rules need a writer or code check that this inline picker cannot edit.",
  "#5": "Changing spawn timing or raid length requires a game code change in a lane.",
  "#7": "Renaming or removing duplicate IDs affects references across the game, so a lane should handle it.",
  "#11": "This line needs a text rewrite or a voice-guide update rather than a data ID swap.",
  "#12": "Two sources disagree on this fact; a lane needs to reconcile which file is right.",
  "#13": "Scene flow and branching logic live in story scripts, so a lane needs to update them.",
  "#19": "This lore note spans multiple places or references an enemy not in the data, so a lane should fix it.",
  "#20": "Two characters ask for the same item and quantity; adjust one quest or relation entry in a lane.",
  "#21": "Multiple questlines share the same opener or step order; vary one chain in a lane.",
  "#22": "This place or skill has no quest step yet (may be deliberate); add a quest step in a lane if needed.",
};

export function codeBreakReason(check: string | null | undefined, entity?: SbEntity | null): string {
  if (check && CODE_REASON_BY_CHECK[check]) return CODE_REASON_BY_CHECK[check];
  if (entity?.kind === "scene") return "Scene choices and reachability live in story scripts, so a lane needs to update them.";
  return "This issue needs a code or multi-file change that cannot be fixed with this inline picker.";
}

/** Determine whether a checker finding can be fixed inline on the review branch or must go to a lane. */
export function classifyBreakFix(
  f: Pick<SbFinding, "check" | "msg">,
  ent: SbEntity | null | undefined,
  idx: EntityIndex,
): BreakFixPlan {
  const msg = String(f.msg ?? "");

  // Only offer the quantity fixer on real invalid/missing/out-of-range quantity findings (not prose mentioning qty/quantity).
  const isRealQtyFinding = ent?.kind === "quest_step"
    && (f.check === "#1" || f.check === "#4" || f.check === "#5")
    && (
      /\b(?:invalid|missing|non-positive|negative|zero|out[- ]of[- ]range|bad)\s+(?:task\.)?(?:qty|quantity)\b/i.test(msg)
      || /\b(?:task\.)?(?:qty|quantity)\s+(?:is\s+|must\s+be\s+)?(?:invalid|missing|zero|negative|<=?\s*0|out[- ]of[- ]range|not\s+a\s+positive)\b/i.test(msg)
    );
  if (isRealQtyFinding) {
    const trader = String(ent.data?.trader ?? ent.links.find((l) => l.rel === "trader")?.id ?? "");
    const task = ent.data?.task ?? {};
    if (trader && typeof task.type === "string" && task.type) {
      const curQty = task.qty;
      return {
        kind: "fixable",
        fixKey: `quest_step:${ent.id}:task.qty`,
        summary: `This quest step has an invalid quantity (${curQty ?? "missing"}).`,
        target: "quest_step",
        trader,
        stepId: ent.id,
        field: "task.qty",
        fieldLabel: "Quantity",
        currentValue: curQty === undefined || curQty === null ? "none" : String(curQty),
        expectedValue: typeof curQty === "number" ? curQty : null,
        inputKind: "int",
        options: [],
        suggestedValue: "1",
        min: 1,
        max: MAX_QTY,
        capNote: `1 to ${MAX_QTY.toLocaleString()}`,
      };
    }
  }

  // #1 Dangling reference on a quest_step task field
  if (f.check === "#1") {
    const m = /^quest_step ([a-z0-9_-]+): (\w+) -> (\w+) "([^"]+)" does not exist$/.exec(msg);
    if (m && ent?.kind === "quest_step") {
      const [, stepId, , targetKind, badId] = m;
      const trader = String(ent.data?.trader ?? ent.links.find((l) => l.rel === "trader")?.id ?? "");
      const task = ent.data?.task ?? {};
      const taskType = String(task.type ?? "");
      const spec = DANGLING_FIELD_MAP[targetKind];
      if (trader && spec && spec.taskTypes.includes(taskType)) {
        const candidates = idx.byKind(targetKind);
        if (candidates.length === 0) {
          return { kind: "code", reason: `No valid ${spec.noun} choices exist in the game data yet, so a lane needs to add them.` };
        }
        const sub = spec.field.slice("task.".length);
        const curRaw = Object.hasOwn(task, sub) ? task[sub] : badId;
        const options = sortedOptions(candidates);
        return {
          kind: "fixable",
          fixKey: `quest_step:${stepId}:${spec.field}`,
          summary: `This quest points to ${spec.noun} “${badId}”, which doesn’t exist in the game data.`,
          target: "quest_step",
          trader,
          stepId,
          field: spec.field,
          fieldLabel: `Pick a real ${spec.noun}`,
          currentValue: String(curRaw ?? badId),
          expectedValue: typeof curRaw === "string" || typeof curRaw === "number" || curRaw === null ? curRaw : null,
          inputKind: "select",
          options,
          suggestedValue: options[0].value,
        };
      }
    }
    return { kind: "code", reason: CODE_REASON_BY_CHECK["#1"] };
  }

  // #2 Kill target does not spawn at the quest's location
  if (f.check === "#2" && ent?.kind === "quest_step") {
    const trader = String(ent.data?.trader ?? ent.links.find((l) => l.rel === "trader")?.id ?? "");
    const task = ent.data?.task ?? {};
    const enemyId = typeof task.enemy_id === "string" ? task.enemy_id : "";
    const locId = typeof task.location === "string" ? task.location : "";
    if (trader && task.type === "kill" && enemyId) {
      const locs = idx.byKind("location");
      const spawningLocs = locs.filter((l) => locRosterIds(l).has(enemyId));
      const enemyLabel = nameOf(idx.get("enemy", enemyId), enemyId);
      if (locId && spawningLocs.length > 0) {
        const options = sortedOptions(
          locs,
          (l) => (locRosterIds(l).has(enemyId) ? "spawns here" : "does not spawn here"),
          (l) => (locRosterIds(l).has(enemyId) ? 0 : 1),
        );
        return {
          kind: "fixable",
          fixKey: `quest_step:${ent.id}:task.location`,
          summary: `${enemyLabel} never spawns at ${nameOf(idx.get("location", locId), locId)}. Pick a place where they appear.`,
          target: "quest_step",
          trader,
          stepId: ent.id,
          field: "task.location",
          fieldLabel: "Location",
          currentValue: locId,
          expectedValue: locId,
          inputKind: "select",
          options,
          suggestedValue: spawningLocs[0].id,
        };
      }
      if (locId) {
        const loc = idx.get("location", locId);
        const roster = locRosterIds(loc);
        const validEnemies = idx.byKind("enemy").filter((e) => roster.has(e.id));
        if (validEnemies.length > 0) {
          const options = sortedOptions(validEnemies, () => `spawns at ${nameOf(loc, locId)}`);
          return {
            kind: "fixable",
            fixKey: `quest_step:${ent.id}:task.enemy_id`,
            summary: `${enemyLabel} doesn’t spawn anywhere yet. Pick an enemy that spawns at ${nameOf(loc, locId)}.`,
            target: "quest_step",
            trader,
            stepId: ent.id,
            field: "task.enemy_id",
            fieldLabel: "Enemy",
            currentValue: enemyId,
            expectedValue: enemyId,
            inputKind: "select",
            options,
            suggestedValue: options[0].value,
          };
        }
      }
    }
    return { kind: "code", reason: CODE_REASON_BY_CHECK["#2"] };
  }

  // #5 Reach level above room/skill cap (spawn window timings stay lane/code fixes)
  if (f.check === "#5" && ent?.kind === "quest_step") {
    const trader = String(ent.data?.trader ?? ent.links.find((l) => l.rel === "trader")?.id ?? "");
    const task = ent.data?.task ?? {};
    const m = /^([a-z0-9_-]+): reach (\w+) level (\d+), but the (room|skill) caps at level (\d+)$/.exec(msg);
    if (m && trader && task.type === "reach") {
      const [, , targetId, levelStr, targetKind, capStr] = m;
      const cap = Number(capStr);
      const curLevel = typeof task.level === "number" ? task.level : Number(levelStr);
      if (Number.isInteger(cap) && cap >= 1) {
        const targetLabel = nameOf(idx.get(targetKind, targetId), targetId);
        return {
          kind: "fixable",
          fixKey: `quest_step:${ent.id}:task.level`,
          summary: `This quest asks for ${targetLabel} level ${levelStr}, but it tops out at level ${cap}.`,
          target: "quest_step",
          trader,
          stepId: ent.id,
          field: "task.level",
          fieldLabel: "Target level",
          currentValue: String(curLevel),
          expectedValue: typeof task.level === "number" ? task.level : null,
          inputKind: "int",
          options: [],
          suggestedValue: String(cap),
          min: 1,
          max: cap,
          capNote: `1 to ${cap}`,
        };
      }
    }
    return { kind: "code", reason: CODE_REASON_BY_CHECK["#5"] };
  }

  // #19 Lore vs roster mismatch on a single location
  if (f.check === "#19" && ent?.kind === "location") {
    const bossM = /vibe text names boss `([a-z0-9_]+)`, but location boss is (`[a-z0-9_]+`|none)/.exec(msg);
    if (bossM) {
      const namedBoss = bossM[1];
      const enemies = idx.byKind("enemy");
      if (enemies.length > 0 && idx.get("enemy", namedBoss)) {
        const curBoss = ent.data?.boss?.enemy_id ?? null;
        const options = sortedOptions(
          enemies,
          (e) => (e.id === namedBoss ? "matches lore" : undefined),
          (e) => (e.id === namedBoss ? 0 : 1),
        );
        return {
          kind: "fixable",
          fixKey: `location:${ent.id}:boss.enemy_id`,
          summary: `The lore names ${nameOf(idx.get("enemy", namedBoss), namedBoss)} as the boss of ${nameOf(ent, ent.id)}, but the game data says ${curBoss ? nameOf(idx.get("enemy", curBoss), curBoss) : "no boss"}.`,
          target: "location",
          locationId: ent.id,
          field: "boss.enemy_id",
          fieldLabel: "Location boss",
          currentValue: curBoss ?? "none",
          expectedValue: curBoss,
          inputKind: "select",
          options,
          suggestedValue: namedBoss,
        };
      }
      return { kind: "code", reason: CODE_REASON_BY_CHECK["#19"] };
    }

    const rosterM = /vibe text names `([a-z0-9_]+)`|vibe text mentions "[^"]+" \(`([a-z0-9_]+)`\)|description mentions "[^"]+" \(`([a-z0-9_]+)`\)/.exec(msg);
    if (rosterM) {
      const namedEnemy = rosterM[1] || rosterM[2] || rosterM[3];
      const existing = locRosterIds(ent);
      const enemies = idx.byKind("enemy").filter((e) => !existing.has(e.id));
      if (namedEnemy && enemies.length > 0 && idx.get("enemy", namedEnemy)) {
        const options = sortedOptions(
          enemies,
          (e) => (e.id === namedEnemy ? "named in lore" : undefined),
          (e) => (e.id === namedEnemy ? 0 : 1),
        );
        return {
          kind: "fixable",
          fixKey: `location:${ent.id}:enemy_pool.add`,
          summary: `The lore mentions ${nameOf(idx.get("enemy", namedEnemy), namedEnemy)} at ${nameOf(ent, ent.id)}, but they aren’t in its enemy list yet.`,
          target: "location",
          locationId: ent.id,
          field: "enemy_pool.add",
          fieldLabel: "Add enemy to this location",
          currentValue: [...existing].sort().join(", ") || "none",
          inputKind: "select",
          options,
          suggestedValue: namedEnemy,
        };
      }
    }
    return { kind: "code", reason: CODE_REASON_BY_CHECK["#19"] };
  }

  return { kind: "code", reason: codeBreakReason(f.check, ent) };
}

/** Validate the client-side value and build the AuthorPayload + display meta for a fixable break. */
export function buildBreakFixPayload(
  plan: Extract<BreakFixPlan, { kind: "fixable" }>,
  rawDraft: string,
  expectedSha: string,
): { ok: true; payload: AuthorPayload; meta: AuthorDisplayMeta } | { ok: false; error: string } {
  const trimmed = rawDraft.trim();
  if (!expectedSha || !/^[0-9a-f]{40}$/.test(expectedSha)) {
    return { ok: false, error: "Wait for the current snapshot to finish loading before saving." };
  }

  if (plan.target === "quest_step") {
    if (!plan.trader || !plan.stepId) {
      return { ok: false, error: "Missing quest step details. Refresh and try again." };
    }
    const field = plan.field as QuestFixField;
    let value: string | number;
    if (plan.inputKind === "int") {
      if (!/^\d+$/.test(trimmed)) {
        return { ok: false, error: `Enter a whole number between ${plan.min ?? 1} and ${plan.max ?? MAX_LEVEL}.` };
      }
      const n = Number(trimmed);
      const min = plan.min ?? 1;
      const max = plan.max ?? (field === "task.qty" ? MAX_QTY : MAX_LEVEL);
      if (!Number.isInteger(n) || n < min || n > max) {
        return { ok: false, error: `Enter a whole number between ${min} and ${max}.` };
      }
      value = n;
    } else {
      if (!trimmed) return { ok: false, error: "Pick a value before saving." };
      if (!plan.options.some((o) => o.value === trimmed)) {
        return { ok: false, error: "Pick one of the listed values from the game data." };
      }
      value = trimmed;
    }
    const chosenLabel = plan.options.find((o) => o.value === String(value))?.label ?? String(value);
    const payload: AuthorPayload = {
      action: "quest-step-update",
      trader: plan.trader,
      id: plan.stepId,
      field,
      value,
      expectedSha,
      ...(plan.expectedValue !== undefined ? { expectedValue: plan.expectedValue } : {}),
    };
    return {
      ok: true,
      payload,
      meta: {
        id: plan.stepId,
        label: `${plan.stepId} (${chosenLabel})`,
        field,
        value: chosenLabel,
      },
    };
  }

  // location roster / boss fix
  if (!plan.locationId) {
    return { ok: false, error: "Missing location details. Refresh and try again." };
  }
  if (!trimmed || !plan.options.some((o) => o.value === trimmed)) {
    return { ok: false, error: "Pick one of the listed enemies from the game data." };
  }
  const field = plan.field as LocationFixField;
  const chosenLabel = plan.options.find((o) => o.value === trimmed)?.label ?? trimmed;
  const payload: AuthorPayload = {
    action: "location-roster-fix",
    location: plan.locationId,
    field,
    value: trimmed,
    expectedSha,
    ...(plan.expectedValue !== undefined ? { expectedValue: plan.expectedValue } : {}),
  };
  return {
    ok: true,
    payload,
    meta: {
      id: plan.locationId,
      label: `${plan.locationId} (${chosenLabel})`,
      field,
      value: chosenLabel,
    },
  };
}

export type BreakGroup<T extends BreakLike = BreakLike> = {
  key: "fixable" | "code" | "other";
  label: string;
  items: T[];
};

const PROBLEM_CHECK_SET = new Set(["#1", "#2", "#4", "#5", "#7", "#12", "#13", "#19"]);

/** True when a StoryMapBreak is a real Problem (matches storybookLogic.isProblem). */
export function isRealProblemBreak(b: Pick<BreakLike, "check" | "severity" | "entity">): boolean {
  if (b.check == null) return true; // derived scene unreachable / dead-end
  if (b.check === "#7" && b.severity === "info") return false;
  return PROBLEM_CHECK_SET.has(b.check);
}

/** Group breaks in rail priority order and assign their initial presentation. */
export function groupStoryBreaks<T extends BreakLike>(breaks: readonly T[]): (BreakGroup<T> & { presentation: "inline" | "open" | "closed" })[] {
  const fixable: T[] = [];
  const code: T[] = [];
  const other: T[] = [];
  for (const b of breaks) {
    if (b.fix?.kind === "fixable") fixable.push(b);
    else if (isRealProblemBreak(b)) code.push(b);
    else other.push(b);
  }
  const groups: BreakGroup<T>[] = [];
  if (fixable.length > 0) groups.push({ key: "fixable", label: "Fixable here", items: fixable });
  if (code.length > 0) groups.push({ key: "code", label: "Needs code", items: code });
  if (other.length > 0) groups.push({ key: "other", label: "Other checks", items: other });
  const inline = groups.length === 1 && breaks.length <= 5;
  return groups.map((group, index) => ({
    ...group,
    presentation: inline ? "inline" : index === 0 ? "open" : "closed",
  }));
}

/** Stable identifier for matching a break before and after a save + re-check. */
export function breakMatchKey(b: Pick<BreakLike, "check" | "entity" | "fix" | "title" | "raw" | "desc">): string {
  if (b.fix?.kind === "fixable") return b.fix.fixKey;
  const ek = b.entity ? `${b.entity.kind}:${b.entity.id}` : "none";
  return `${b.check ?? "derived"}:${ek}:${b.raw ?? b.title}`;
}
