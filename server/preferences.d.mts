export const PREFERENCE_SCHEMA_VERSION: 1;
export const PREFERENCE_MODES: readonly ["auto", "ask-first", "require-owner"];
export const PREFERENCE_SOURCES: readonly ["owner", "learned", "convention"];
export const PROTECTED_CONSTRAINT_CATEGORIES: readonly ["authority", "credential-protection", "safety"];

export type PreferenceMode = (typeof PREFERENCE_MODES)[number];
export type PreferenceSource = (typeof PREFERENCE_SOURCES)[number];
export type PreferenceScope = "studio" | "project";
type JsonValue = PreferenceValue | JsonValue[];
export type PreferenceValue = string | boolean | number | null | { [key: string]: JsonValue };
export interface PreferenceInput {
  key: string;
  category: string;
  value: PreferenceValue;
  mode?: PreferenceMode;
  source?: PreferenceSource;
  protected?: boolean;
}
export interface PreferenceEntry extends PreferenceInput {
  mode: PreferenceMode;
  source: PreferenceSource;
  consecutiveCorrections: number;
  consecutiveAccepts: number;
  updatedAt: string;
}
export interface PreferenceFeedback {
  key: string;
  category: string;
  outcome: "correction" | "accept";
  value?: PreferenceValue;
}
export interface PreferenceDocument {
  schemaVersion: 1;
  scope: PreferenceScope | "effective";
  teamId?: string;
  updatedAt: string;
  preferences: PreferenceEntry[];
  unreadable?: true;
  error?: string;
}
export interface PreferenceActor { kind: "owner" | "agent"; id: string }
export interface PreferenceResult { ok: true; preference: PreferenceEntry }
export function readPreferences(scope: PreferenceScope, teamId?: string, baseDir?: string): PreferenceDocument;
export function setPreference(scope: PreferenceScope, input: PreferenceInput, actor: PreferenceActor,
  teamId?: string, baseDir?: string): PreferenceResult;
export function recordPreferenceFeedback(teamId: string, input: PreferenceFeedback, actor: PreferenceActor,
  baseDir?: string): PreferenceResult;
export function resolveEffectivePreferences(teamId: string, baseDir?: string): PreferenceDocument;
export function promotePreferenceToStudio(teamId: string, key: string, opts: { force?: boolean } | undefined,
  actor: PreferenceActor, baseDir?: string): PreferenceResult;
