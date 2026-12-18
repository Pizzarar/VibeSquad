// idea-2777: Needs-you reason clamps to 2 lines; a toggle shows only when the text is really clipped.
/** True when the collapsed (line-clamped) element hides text. 1px slack for sub-pixel rounding. */
export function isReasonClipped(scrollHeight: number, clientHeight: number): boolean {
  return clientHeight > 0 && scrollHeight - clientHeight > 1;
}
/** The toggle shows when clipped while collapsed, and stays while expanded so the user can collapse again. */
export function showReasonToggle(clipped: boolean, expanded: boolean): boolean {
  return clipped || expanded;
}
