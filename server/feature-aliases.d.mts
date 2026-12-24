export interface FeatureAliasEntry {
  readonly name: string;
  readonly aliases: readonly string[];
}
export declare const FEATURE_ALIASES: Readonly<Record<string, readonly FeatureAliasEntry[]>>;
export declare function normalizeFeatureText(raw: unknown): string;
export declare function resolveCanonicalFeature(projectId: unknown, raw: unknown): string | null;
export declare function canonicalFeatureName(projectId: unknown, raw: unknown): string;
