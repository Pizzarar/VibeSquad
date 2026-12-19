const CONFIRM_THRESHOLD = 0.85;

export function slideProgress(distance: number, travel: number): number {
  return travel > 0 ? Math.min(1, Math.max(0, distance / travel)) : 0;
}

export function shouldConfirmSlide(progress: number, released: boolean, disabled: boolean): boolean {
  return released && !disabled && progress >= CONFIRM_THRESHOLD;
}
