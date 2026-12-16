// Match project-relative directories, before either listing backend spends its file budget.
export const isMediaNoise = (path) => /^(?:docs\/(?:ux-review|shots|lanes\/[^/]+\/ux-)|playtest\/screenshots|tools\/visual_goldens|src-tauri\/icons|scratch\/shots)[^/]*\//i.test(path);
