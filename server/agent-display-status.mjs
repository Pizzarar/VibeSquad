/** Display the runner's current state, with its terminal detail for closed sessions. */
export function agentDisplayStatus(agent) {
  if (agent?.archivedAt) return "archived";
  const status = String(agent?.status ?? "unknown").trim();
  // A live runner checks process liveness; the roster's log fallback checks the runner lifetime.
  // Only a closed snapshot needs the lost/exited flags to recover the runner's more specific status.
  if (status === "closed" && agent.lost === true) return "lost";
  if (status === "closed" && agent.exited === true) return "exited";
  return status;
}
