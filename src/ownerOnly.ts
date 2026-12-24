// What a view-only visitor reads when the server keeps something for the owner. The server's own text explains the local
// token to command-line callers; it never belongs on a page.
export const OWNER_ONLY_READ = "Only the owner can see this";
export const OWNER_ONLY_WRITE = "Only the owner can change this";

/** A failed answer in plain words: the owner-only refusal, else what the server said, else its status number. */
export function refusalText(status: number, body: unknown, write = false): string {
  const { error, readOnly } = (body && typeof body === "object" ? body : {}) as { error?: unknown; readOnly?: unknown };
  if (status === 403 && readOnly === true) return write ? OWNER_ONLY_WRITE : OWNER_ONLY_READ;
  return typeof error === "string" && error ? error : `the server answered ${status}`;
}

/** "Could not read X: why.", or just the owner-only sentence, which needs no "could not". */
export const readFailure = (couldNot: string, why: string): string =>
  why === OWNER_ONLY_READ ? `${OWNER_ONLY_READ}.` : `${couldNot}: ${why.replace(/\.+$/, "")}.`;
