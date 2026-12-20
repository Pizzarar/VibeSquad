import type { ComponentType } from "react";

export type StationDescriptor = {
  id: string;
  n: number;
  label: string;
  forLine: string;
  Body?: ComponentType<{ project: string; screenId?: string; artifactId?: string }>;
};
