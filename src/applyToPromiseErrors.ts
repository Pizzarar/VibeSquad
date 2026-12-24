/** Formats raw vs:decision fenced blocks as plain readable lines for the Apply to Promise excerpt. */
export function plainExcerptText(text: string): string {
  return text.replace(/```vs:decision[ \t]*\r?\n([\s\S]*?)```/gi, (_match, body: string) => {
    const out: string[] = [];
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^(?:vs:riff|riff)\b/i.test(line)) continue;
      const m = /^([a-z:]+)\s*:\s*(.*)$/i.exec(line);
      if (!m) { out.push(line); continue; }
      const key = m[1].toLowerCase();
      const val = m[2].trim();
      if (!val) continue;
      if (key === "kind" || key === "vs:riff" || key === "riff") continue;
      if (key === "summary") out.push(val);
      else if (key === "decides") out.push(`Decides: ${val}`);
      else if (key === "do" || key === "action" || key === "recommend") out.push(`Suggested: ${val}`);
      else if (key === "alt" || key === "alternative" || key === "option") out.push(`Option: ${val}`);
      else out.push(line);
    }
    return out.join("\n");
  });
}

/** Turns raw server/network errors from Apply to Promise into plain words (what went wrong and what to do). */
export function describePromiseError(
  raw: string,
  opts?: { code?: string; action?: "load" | "save" },
): { summary: string; detail: string } {
  const code = (opts?.code ?? "").trim();
  const message = raw.trim();
  const detail = [code, message].filter((s, i, a) => s && (i === 0 || !a[0].includes(s))).join(": ");
  const hay = `${code} ${message}`;

  if (/PROPOSAL_REVISION_CONFLICT|PROPOSAL_REVISION_MISMATCH|PROPOSAL_SHA_MISMATCH|revision changed|target changed/i.test(hay)) {
    return {
      summary: "This promise changed while you were editing it. Close and reopen Apply to Promise, then try again.",
      detail,
    };
  }
  if (/SQLITE_BUSY|database is locked|\bBUSY\b/i.test(hay)) {
    return {
      summary: "VibeSquad is busy saving something else. Wait a moment and try again.",
      detail,
    };
  }
  if (/PROPOSAL_OWNER_ONLY|only the owner/i.test(hay)) {
    return {
      summary: "Only the owner can save to a promise. Ask the owner to do this.",
      detail,
    };
  }
  if (/PROPOSAL_NOT_FOUND|unknown proposal/i.test(hay)) {
    return {
      summary: "That promise could not be found. Pick another promise or start a new one.",
      detail,
    };
  }
  if (/PROPOSAL_NOT_AUTHORIZED|requires an authorized/i.test(hay)) {
    return {
      summary: "This promise is not approved for work yet, so it cannot take a correction. Uncheck “Apply as a correction” or approve it first.",
      detail,
    };
  }
  if (/PROPOSAL_AMBIGUOUS|duplicate proposal/i.test(hay)) {
    return {
      summary: "Two promises share that name. Pick a different one or start a new promise.",
      detail,
    };
  }
  if (/PROPOSAL_LIMIT|limit of \d+ records/i.test(hay)) {
    return {
      summary: "This area has reached its promise limit. Close an older promise, then try again.",
      detail,
    };
  }
  if (/PROPOSAL_INVALID|invalid record|expected valid|invalid team or lane/i.test(hay)) {
    return {
      summary: "Some details were not accepted. Check the text and title, then try again.",
      detail,
    };
  }
  if (/failed to fetch|networkerror|load failed|fetch failed/i.test(hay)) {
    return {
      summary: "Could not reach VibeSquad. Check that it is running, then try again.",
      detail,
    };
  }
  return {
    summary: opts?.action === "load"
      ? "Could not load the promises right now. Close this window and try again."
      : "Could not save this to the promise. Wait a moment and try again.",
    detail,
  };
}
