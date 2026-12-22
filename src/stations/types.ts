import type { ComponentType } from "react";

export type StationDescriptor = {
  id: string;
  n: number;
  label: string;
  forLine: string;
  /** Display-only station: the frame renders no send/ask/hit controls (no POST path at all). */
  readOnly?: boolean;
  Body?: ComponentType<{ project: string; screenId?: string; artifactId?: string }>;
};
