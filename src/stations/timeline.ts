import { ShellV2Timeline } from "../ShellV2Timeline";
import type { StationDescriptor } from "./types";

export const timelineStation: StationDescriptor = {
  id: "timeline",
  n: 16,
  label: "Timeline",
  forLine: "",
  Body: ShellV2Timeline,
};
