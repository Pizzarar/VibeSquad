// Storybook story map: reading order, the route a player takes to a scene, and what they know by then. Pure, no React.
import { cleanTodo, type EntityIndex, type SbArc, type SbArcGate, type SbEntity } from "./storybookLogic.ts";

export type RouteChoice = { to: string; sets: string | null; needs: string | null };
export type RouteStep = { path: string[]; flags: string[][] };

const ROUTE_STATE_CAP = 20_000;

/** Shortest way from the start to a scene that respects locked choices, with what the game remembers after each scene. Null = no way there. */
export function routeTo(startId: string, targetId: string, choicesOf: (id: string) => readonly RouteChoice[]): RouteStep | null {
  type State = { id: string; flags: string[]; prev: State | null };
  const keyOf = (id: string, flags: readonly string[]) => `${id}\u0000${[...flags].sort().join("\u0000")}`;
  const queue: State[] = [{ id: startId, flags: [], prev: null }];
  const seen = new Set([keyOf(startId, [])]);
  for (let i = 0; i < queue.length && queue.length < ROUTE_STATE_CAP; i++) {
    const at = queue[i];
    if (at.id === targetId) {
      const path: string[] = [];
      const flags: string[][] = [];
      for (let s: State | null = at; s; s = s.prev) { path.unshift(s.id); flags.unshift(s.flags); }
      return { path, flags };
    }
    for (const c of choicesOf(at.id)) {
      if (c.needs && !at.flags.includes(c.needs)) continue;
      const flags = c.sets && !at.flags.includes(c.sets) ? [...at.flags, c.sets] : at.flags;
      const key = keyOf(c.to, flags);
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push({ id: c.to, flags, prev: at });
    }
  }
  return null;
}

/**
 * Quest steps in the order a player meets them: story stage, then place in the character's own chain. At a tie, characters who are
 * open from the start come first. A step never comes before the one it follows.
 */
export function questReadingOrder(chains: readonly { traderId: string; steps: readonly { id: string }[] }[], arc: SbArc | undefined): string[] {
  const stage = new Map<string, number>();
  const openAtStart = new Set<string>();
  for (const a of arc?.arcs ?? []) {
    if (a.level_0) openAtStart.add(a.trader);
    for (const s of a.steps) stage.set(s.id, s.stage);
  }
  const rows = chains.flatMap((chain, c) => {
    let reached = 0;
    return chain.steps.map((s, i) => {
      reached = Math.max(reached, stage.get(s.id) ?? 0);
      return { id: s.id, stage: reached, i, late: openAtStart.has(chain.traderId) ? 0 : 1, c };
    });
  });
  return rows.sort((a, b) => a.stage - b.stage || a.i - b.i || a.late - b.late || a.c - b.c).map((r) => r.id);
}

/** What has to be true before a step opens, in plain words. The step before it is left out: the map already shows that line. */
export function opensWhen(gates: readonly SbArcGate[], idx: EntityIndex): string[] {
  const nm = (kind: string, id?: string | null) => (id ? cleanTodo(idx.get(kind, id)?.display ?? id.replace(/_/g, " ")) : "");
  const out: string[] = [];
  for (const g of gates) {
    if (g.type === "map" && g.id) out.push(`${nm("location", g.id)} is open`);
    else if (g.type === "key" && g.id) out.push(`the player has ${nm("item", g.id)}`);
    else if (g.type === "room" && g.id) out.push(`${nm("room", g.id)}${g.level ? ` is level ${g.level}` : " is built"}`);
    else if (g.type === "skill" && g.id) out.push(`${nm("skill", g.id)}${g.level ? ` is level ${g.level}` : " is learned"}`);
    else if (g.type === "rep" && g.trader) out.push(`${nm("trader", g.trader)} trusts the player (${g.rep})`);
    else if (g.type === "trader_unlock" && g.id) out.push(`${nm("trader", g.id)} is unlocked`);
  }
  return out;
}

export type PlayerKnows = { met: string[]; done: string[]; places: string[] };

/** What the player has seen by the last scene of a path: people met (this scene included), quests finished before it, places visited. */
export function playerKnows(path: readonly { title: string; people: readonly string[]; quest: boolean; places: readonly string[] }[]): PlayerKnows {
  return {
    met: [...new Set(path.flatMap((n) => n.people))],
    done: path.slice(0, -1).filter((n) => n.quest).map((n) => n.title),
    places: [...new Set(path.flatMap((n) => n.places))],
  };
}

/** The place a step or scene happens in, when the story data links one. */
export function placesOf(e: SbEntity, idx: EntityIndex): string[] {
  return [...new Set(e.links.filter((l) => l.kind === "location").map((l) => idx.get("location", l.id)).filter((x): x is SbEntity => Boolean(x)).map((x) => cleanTodo(x.display)))];
}
