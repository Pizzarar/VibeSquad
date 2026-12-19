// Shared read-only ACP mode confirmation (runner/adapters/acp.mjs readOnlyWorker + server/guest-acp.mjs).
// Positive confirmation only: a mode notification for OUR session and/or the set_mode reply must name `mode`,
// and neither may report anything else.
export function modeConfirmed({ mode, reported, state, sessionId }) {
  const current = state?.modes?.currentModeId ?? state?.currentModeId;
  return (reported ?? current) === mode
    && (current == null || current === mode)
    && !(state?.sessionId != null && state.sessionId !== sessionId);
}
export function replyMode(state) { return state?.modes?.currentModeId ?? state?.currentModeId; }
