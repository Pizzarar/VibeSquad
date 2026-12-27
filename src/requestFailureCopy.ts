// Plain-English wording for a request that failed with only a status code to go on (never shows "HTTP 500" to the owner).
export function requestFailureText(status: number | undefined | null): string {
  if (status === 401 || status === 403) return "The server refused this request.";
  if (status === 404) return "The server doesn't have that (it may be an older version).";
  if (status === 408 || status === 504) return "The server took too long to answer.";
  if (status === 413) return "That is too large for the server to take.";
  if (status === 429) return "The server is busy right now. Try again in a moment.";
  if (typeof status === "number" && status >= 500) return "The server hit a problem. Try again in a moment.";
  return "The request didn't go through.";
}
