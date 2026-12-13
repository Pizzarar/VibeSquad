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
