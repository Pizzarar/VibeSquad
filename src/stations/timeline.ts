import { ShellV2Timeline } from "../ShellV2Timeline";
import type { StationDescriptor } from "./types";

export const timelineStation: StationDescriptor = {
  id: "timeline",
  n: 16,
  label: "Timeline",
  forLine: "Track waves, spaces, progress and blockers across the project.",
  Body: ShellV2Timeline,
};
