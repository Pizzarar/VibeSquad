// Pure friendly model display-name rules shared between server (conference-changes.mjs) and client (ConferenceChanges.tsx).
// Zero Node-only dependencies so both Vite and Node can import it directly.
import { GROK_SUB_PREFIX, MODEL_FAMILIES } from "./provider-registry.mjs";

const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const KIMI_LABEL = MODEL_FAMILIES.kimi.label;
const GROK_LABEL = MODEL_FAMILIES.grok.label;

/** @type {ReadonlyArray<readonly [RegExp, string]>} */
export const FRIENDLY_MODEL_RULES = Object.freeze([
  [/^(?:[\w-]+\/)?gpt-6\.2-sol(?:-(?:low|medium|high|xhigh))?$/i, "Sol"],
  [/^(?:[\w-]+\/)?gpt-6\.3-astra(?:-(?:low|medium|high|xhigh))?$/i, "Astra"],
  [/^(?:[\w-]+\/)?gemini(?:[\w.-]*-)?neon(?:-(?:low|medium|high|xhigh))?$/i, "Neon"],
  [/^(?:[\w-]+\/)?gemini(?:[\w.-]*-)?carbon(?:-(?:low|medium|high|xhigh))?$/i, "Carbon"],
  [/^(?:[\w-]+\/)?gemini(?:[\w.-]*-)?hydrogen(?:-(?:low|medium|high|xhigh))?$/i, "Hydrogen"],
  [/^(?:[\w-]+\/)?gemini(?:[\w.-]*-)?helium(?:-(?:low|medium|high|xhigh))?$/i, "Helium"],
  [/^(?:[\w-]+\/)?claude-opus[\w.-]*$/i, "Opus"],
  [/^(?:[\w-]+\/)?claude-sonnet[\w.-]*$/i, "Sonnet"],
  [/^(?:[\w-]+\/)?claude-haiku[\w.-]*$/i, "Haiku"],
  [/^(?:[\w-]+\/)?claude-fable[\w.-]*$/i, "Fable"],
  [/^(?:claude\s+)?opus(?:\s+\d+(?:\.\d+)*)?$/i, "Opus"],
  [/^(?:claude\s+)?sonnet(?:\s+\d+(?:\.\d+)*)?$/i, "Sonnet"],
  [/^(?:claude\s+)?haiku(?:\s+\d+(?:\.\d+)*)?$/i, "Haiku"],
  [/^(?:claude\s+)?fable(?:\s+\d+(?:\.\d+)*)?$/i, "Fable"],
  [/^(?:[\w-]+\/)?kimi[\w.-]*$/i, KIMI_LABEL],
  [/^(?:[\w-]+\/)?grok[\w.-]*$/i, GROK_LABEL],
  [/^sol$/i, "Sol"],
  [/^astra$/i, "Astra"],
  [/^neon$/i, "Neon"],
  [/^carbon$/i, "Carbon"],
  [/^hydrogen$/i, "Hydrogen"],
  [/^helium$/i, "Helium"],
].map(rule => Object.freeze(rule)));

/** @type {ReadonlyArray<readonly [RegExp, string]>} */
export const INLINE_MODEL_RULES = Object.freeze([
  [/(?<![\w/])(?:[\w-]+\/)?gpt-6\.2-sol(?:-(?:low|medium|high|xhigh))?(?![\w-])/gi, "Sol"],
  [/(?<![\w/])(?:[\w-]+\/)?gpt-6\.3-astra(?:-(?:low|medium|high|xhigh))?(?![\w-])/gi, "Astra"],
  [/(?<![\w/])(?:[\w-]+\/)?gemini(?:[\w.-]*-)?neon(?:-(?:low|medium|high|xhigh))?(?![\w-])/gi, "Neon"],
  [/(?<![\w/])(?:[\w-]+\/)?gemini(?:[\w.-]*-)?carbon(?:-(?:low|medium|high|xhigh))?(?![\w-])/gi, "Carbon"],
  [/(?<![\w/])(?:[\w-]+\/)?gemini(?:[\w.-]*-)?hydrogen(?:-(?:low|medium|high|xhigh))?(?![\w-])/gi, "Hydrogen"],
  [/(?<![\w/])(?:[\w-]+\/)?gemini(?:[\w.-]*-)?helium(?:-(?:low|medium|high|xhigh))?(?![\w-])/gi, "Helium"],
  [/(?<![\w/])(?:[\w-]+\/)?claude-opus[\w.-]*(?![\w-])/gi, "Opus"],
  [/(?<![\w/])(?:[\w-]+\/)?claude-sonnet[\w.-]*(?![\w-])/gi, "Sonnet"],
  [/(?<![\w/])(?:[\w-]+\/)?claude-haiku[\w.-]*(?![\w-])/gi, "Haiku"],
  [/(?<![\w/])(?:[\w-]+\/)?claude-fable[\w.-]*(?![\w-])/gi, "Fable"],
  [new RegExp(`(?<![\\w/])${escapeRegExp(GROK_SUB_PREFIX)}[\\w.-]+(?![\\w-])`, "gi"), GROK_LABEL],
  [/(?<![\w/])(?:[\w-]+\/)?kimi-[\w.-]+(?![\w-])/gi, KIMI_LABEL],
  [/\b(?:Claude\s+)?Opus\s+\d+(?:\.\d+)*\b/gi, "Opus"],
  [/\b(?:Claude\s+)?Sonnet\s+\d+(?:\.\d+)*\b/gi, "Sonnet"],
  [/\b(?:Claude\s+)?Haiku\s+\d+(?:\.\d+)*\b/gi, "Haiku"],
  [/\b(?:Claude\s+)?Fable\s+\d+(?:\.\d+)*\b/gi, "Fable"],
].map(rule => Object.freeze(rule)));

/** Match a trimmed model label or ID to its short friendly display name. */
export function matchFriendlyModelName(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  for (const [pattern, friendly] of FRIENDLY_MODEL_RULES) {
    if (pattern.test(trimmed)) return friendly;
  }
  const leaf = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
  for (const [pattern, friendly] of FRIENDLY_MODEL_RULES) {
    if (pattern.test(leaf)) return friendly;
  }
  return trimmed;
}
