import { createElement } from "react";
import { UsageDashboard } from "../UsageDashboard";
import type { StationDescriptor } from "./types";

export const usageStation: StationDescriptor = {
  id: "usage", n: 8, label: "Usage",
  forLine: "Check provider limits and see where the spend went.",
  Body: ({ project }) => createElement(UsageDashboard, { project }),
};
