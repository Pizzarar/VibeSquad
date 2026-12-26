// Plain wording for the new-look Storybook. The story checker's own messages are written for developers;
// "Fix it" still passes those on word for word, because the agent needs the ids and line numbers.
import { cleanTodo, type EntityIndex, type SbEntity, type SbFinding } from "./storybookLogic.ts";

const words = (id: string) => id.replace(/_/g, " ");

/** A break the owner can read, or null when the message has no plain version yet. */
export function plainBreak(f: Pick<SbFinding, "check" | "msg">, ent: SbEntity | null | undefined, idx: EntityIndex): { title: string; desc: string } | null {
  const name = ent ? cleanTodo(ent.display) : "";
  const enemy = (id: string) => idx.get("enemy", id)?.display ?? words(id);
  const place = (id: string) => idx.get("location", id)?.display ?? words(id);
  let m: RegExpExecArray | null;
  if ((m = /^(\w+) ([\w-]+): \w+ -> (\w+) "([^"]+)" does not exist$/.exec(f.msg))) {
    const targetKind = m[3];
    const kindWord = targetKind === "quest_step" ? "quest step" : words(targetKind);
    const niceTarget = words(m[4]);
    const verb = targetKind === "item" ? "asks for" : "points to";
    return {
      title: name ? `${name} ${verb} a missing ${kindWord}` : `Missing ${kindWord}`,
      desc: `It ${verb} “${niceTarget}”, which isn’t in the game’s files yet.`,
    };
  }
  if ((m = /^[\w-]+: kills (\w+) at (\w+), but \w+ never spawns there(?: \((spawns at: ([^)]+)|spawns nowhere)\))?$/.exec(f.msg))) {
    const enemyName = enemy(m[1]);
    const locName = place(m[2]);
    const whereList = m[4] ? m[4].split(/,\s*/).map((id) => place(id)).join(", ") : "";
    return {
      title: `${enemyName} does not appear at ${locName}`,
      desc: whereList
        ? `${name || "This quest"} sends the player after ${enemyName} at ${locName}, but they only show up at ${whereList}.`
        : `${name || "This quest"} sends the player after ${enemyName} at ${locName}, but they don’t show up anywhere yet.`,
    };
  }
  if ((m = /^[\w-]+: kills (\w+) but \w+ spawns at no location$/.exec(f.msg))) {
    const enemyName = enemy(m[1]);
    return {
      title: `${enemyName} does not appear anywhere`,
      desc: `${name || "This quest"} sends the player after ${enemyName}, but they don’t show up at any place yet.`,
    };
  }
  if ((m = /: kill (\w+)(?: x(\d+))? cannot happen in a default-length raid/.exec(f.msg))) {
    return { title: `${name || "A quest"} can’t be done in a normal raid`, desc: `${enemy(m[1])}${m[2] ? ` (${m[2]} needed)` : ""} only turns up after a normal raid has ended. It needs a longer raid.` };
  }
  if ((m = /: reach (\w+) level (\d+), but the (room|skill) caps at level (\d+)$/.exec(f.msg))) {
    const target = idx.get(m[3], m[1])?.display ?? words(m[1]);
    return { title: `${name || "A quest"} asks for a level that’s too high`, desc: `${target} tops out at level ${m[4]}, but this step asks for level ${m[2]}.` };
  }
  if ((m = /^cross-kind id "(\w+)" is used by (.+)$/.exec(f.msg))) {
    const who = [...m[2].matchAll(/\(([^)]+)\)/g)].map((x) => x[1]);
    return { title: `${who.join(" and ")} are easy to mix up`, desc: `The game’s files call both of them “${words(m[1])}”.` };
  }
  if ((m = /vibe text names `\w+` \((.+?)\), but roster/.exec(f.msg))) {
    return { title: `${m[1]} never shows up in ${name || "this place"}`, desc: `The description of ${name || "this place"} mentions them, but the game does not put them there.` };
  }
  if (f.check === "#3") {
    const title = `Design notes are out of date${name ? `: ${name}` : ""}`;
    if ((m = /lists `(\w+)` but the data does not spawn it/.exec(f.msg))) return { title, desc: `The notes put ${enemy(m[1])} here, but the game does not.` };
    if ((m = /quotes "(.+?)" at .*no longer contains it/.exec(f.msg))) return { title, desc: `They quote “${m[1]}”, which is no longer in the game.` };
    if ((m = /says "(.+?)" at .*no longer mentions it/.exec(f.msg))) return { title, desc: `They mention “${m[1]}” where the game no longer does.` };
    if (/ cites \w+ at .* but the step is now at /.test(f.msg)) return { title, desc: "They point at the wrong line of the quest file, because the quest has moved." };
    if (/ scores \w+ as .* but data is /.test(f.msg)) return { title, desc: "They describe an older version of this quest." };
    return { title, desc: f.msg };
  }
  return null;
}

/** What a quest asks for, as the start of a sentence: "Bring 10" [Bandage], "Defeat 8" [Depot Scav] "in" [Customs Depot]. */
export function taskWords(task: { type?: unknown; qty?: unknown; enemy_id?: unknown; skill?: unknown }): { verb: string; place: string } {
  const qty = Number(task.qty) || 0;
  switch (task.type) {
    case "deliver": return { verb: qty ? `Bring ${qty}` : "Bring", place: "to" };
    case "kill": return { verb: ["Defeat", qty || "", task.enemy_id ? "" : "enemies"].filter(Boolean).join(" "), place: "in" };
    case "extract": return { verb: `Get out alive${qty > 1 ? ` ${qty} times` : ""}`, place: "from" };
    case "reach": return { verb: task.skill ? "Train" : "Build", place: "in" };
    default: return { verb: [words(String(task.type ?? "")), qty ? `×${qty}` : ""].filter(Boolean).join(" "), place: "in" };
  }
}

export type NoStory = { why: string; ask: string | null; draft: (name: string) => string };
const setUp = (name: string) => `Teach Storybook to read ${name}’s story files (scenes, characters, items and text).\n`;

/** Why a project has no Storybook. `files` is every file in it, or null when that is not known. */
export function noStorybookReason(projectId: string, files: readonly string[] | null): NoStory {
  if (projectId.toLowerCase() === "vibesquad") {
    return { why: "VibeSquad is an app, not a game, so it has no story to show here. Pick one of your games on the left.", ask: null, draft: setUp };
  }
  if (files && files.every((file) => /^(?:docs|\.[^/]+)\/|^[^/]+\.md$|^\.[^/]+$/i.test(file))) {
    return {
      why: "This game is still at the idea stage: it only has notes so far. Its story shows up here once it has characters, scenes or quests.",
      ask: "Riff on the story",
      draft: (name) => `Riff with me on the story for ${name}: who is in it, where it happens and how it starts.\n`,
    };
  }
  return { why: "Storybook can’t read this project’s story files yet.", ask: "Ask Overlord to set it up", draft: setUp };
}
