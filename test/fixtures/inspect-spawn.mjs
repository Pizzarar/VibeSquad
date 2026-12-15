// These fixtures inspect hook output without dispatching a runner. Settle any
// reservation as an aborted dispatch, just as the runner does on spawn failure.
export async function inspectSpawn(before, request) {
  let settle;
  try {
    return (await before({ request, onDispatch: callback => { settle = callback; } })) ?? request;
  } finally {
    await settle?.();
  }
}

// Routing fixtures exercise the downstream cap, family and tier checks. A bare
// provider is the UI placeholder. Explicit pins simulate an owner exception.
export function routingFixture(before) {
  return ctx => {
    const request = { ...ctx.request };
    const labels = request.labels;
    if (labels) {
      request.labels = { ...labels, "vs.override-reason": "Exercise routing constraints" };
      if (!request.config.model && !labels["vs.profile-derived"]) request.labels["vs.profile-derived"] = "provider";
    } else {
      request.env = { VS_PROFILE_DERIVED: "provider", ...request.env, VS_OVERRIDE_REASON: "Exercise routing constraints" };
    }
    return before({ ...ctx, request, reviewCaller: async () => ({ kind: "owner" }) });
  };
}
