import { useEffect, useRef, useState } from "react";
import { DEMO } from "./demoFlag";
import { isImeComposing } from "./IdeaInbox";
import { MarkdownRenderer } from "./Timeline";
import { AllowRulesModal } from "./AllowRulesModal";
import { useVibe } from "./AngelBezel";
import { foldTarget, useFoldReady } from "./oneChatFoldReady";
import { getOneChatArmed, setOneChatChip, useOneChatArmed, type OneChatChip } from "./oneChatPrefill";
import { focusOneChat } from "./prefillOverlordChat";
import { buildKeepPlanning, buildPlanApprove, orderPlanActions, planWasEdited, suggestionLabel, suggestionScope, type PlanAction } from "./paseoPermissionsLogic";

type PermissionCardProps = {
  p: any;
  agentId: string;
  agentName?: string;
  permInputs: Record<string, string>;
  setPermInputs: React.Dispatch<React.SetStateAction<Record<string, string>>>;
};

export function respondToPermission(agentId: string, requestId: string, response: Record<string, unknown>): Promise<void> {
  if (DEMO) return Promise.resolve();
  // Runner agents never raise permission prompts (their approval policy is set at spawn), so there is nothing to answer.
  return Promise.reject(new Error(`no permission prompt to answer for ${agentId} (${requestId}, ${Object.keys(response).length} fields)`));
}

function extractCommandPreview(input: Record<string, unknown>, detail?: Record<string, unknown>): string | null {
  const cmd =
    (input.command as string | undefined) ??
    (input.cmd as string | undefined) ??
    (detail?.command as string | undefined);
  if (!cmd) return null;
  const parts: string[] = [cmd];
  if (input.cwd) parts.push(`# cwd: ${input.cwd}`);
  if (input.description) parts.push(`# ${input.description}`);
  return parts.join("\n");
}

function extractDiffPreview(input: Record<string, unknown>, detail?: Record<string, unknown>): { filePath?: string; content: string } | null {
  const filePath =
    (input.file_path as string | undefined) ??
    (input.filePath as string | undefined) ??
    (input.path as string | undefined);

  const unifiedDiff =
    (input.unifiedDiff as string | undefined) ??
    (detail?.unifiedDiff as string | undefined);

  if (unifiedDiff) return { filePath, content: unifiedDiff };

  if (typeof input.old_string === "string" || typeof input.new_string === "string") {
    const lines: string[] = [];
    if (filePath) lines.push(`--- ${filePath}`, `+++ ${filePath}`);
    if (typeof input.old_string === "string") {
      for (const l of (input.old_string as string).split("\n")) lines.push(`-${l}`);
    }
    if (typeof input.new_string === "string") {
      for (const l of (input.new_string as string).split("\n")) lines.push(`+${l}`);
    }
    return { filePath, content: lines.join("\n") };
  }

  if (typeof input.content === "string") {
    return { filePath, content: input.content };
  }

  if (filePath) {
    return { filePath, content: "" };
  }

  return null;
}

function extractGenericPreview(input: Record<string, unknown>): string | null {
  const SKIP = new Set(["questions", "plan", "answers", "answer"]);
  const keys = Object.keys(input).filter((k) => !SKIP.has(k));
  if (!keys.length) return null;
  const pairs = keys.map((k) => {
    const v = input[k];
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return `${k}: ${s.length > 200 ? s.slice(0, 200) + "…" : s}`;
  });
  return pairs.join("\n");
}

// ─── Pure helpers (exported for tests) ────────────────────────────────────────

export function parseRecommendedOption(label: string): { cleanLabel: string; recommended: boolean } {
  const re = /\s*(?:\(Recommended\)|\[Recommended\]|-\s*Recommended)\s*/gi;
  if (re.test(label)) {
    const cleanLabel = label.replace(/\s*(?:\(Recommended\)|\[Recommended\]|-\s*Recommended)\s*/gi, "").trim();
    return { cleanLabel, recommended: true };
  }
  return { cleanLabel: label, recommended: false };
}

export function areAllQuestionsAnswered(
  questions: Array<{ question?: string; header?: string }>,
  selectedByQ: Record<number, string>,
  otherByQ: Record<number, string>,
): boolean {
  if (questions.length === 0) {
    return Boolean((otherByQ[0] ?? selectedByQ[0] ?? "").trim());
  }
  return questions.every((_, qi) => {
    const val = (selectedByQ[qi] === "__other__" ? otherByQ[qi] : selectedByQ[qi]) ?? "";
    return val.trim().length > 0;
  });
}

export function buildQuestionSubmission(
  inputObj: Record<string, unknown>,
  questions: Array<{ question?: string; header?: string }>,
  selectedByQ: Record<number, string>,
  otherByQ: Record<number, string>,
): { behavior: "allow"; updatedInput: Record<string, unknown> } {
  const answers: Record<string, string> = {};
  questions.forEach((q, qi) => {
    const key = q.question || q.header || `q${qi + 1}`;
    const val = ((selectedByQ[qi] === "__other__" ? otherByQ[qi] : selectedByQ[qi]) ?? "").trim();
    answers[key] = val;
  });

  let firstAnswer: string;
  if (questions.length === 0) {
    firstAnswer = ((selectedByQ[0] === "__other__" ? otherByQ[0] : selectedByQ[0]) ?? "").trim();
  } else {
    const firstKey = questions[0].question || questions[0].header || "q1";
    firstAnswer = answers[firstKey] ?? "";
  }

  return {
    behavior: "allow",
    updatedInput: {
      ...inputObj,
      answer: firstAnswer,
      answers: { ...((inputObj.answers as Record<string, string>) ?? {}), ...answers },
    },
  };
}

// ─── Component ────────────────────────────────────────────────────────────────

export function PermissionCard({ p, agentId, agentName, permInputs, setPermInputs }: PermissionCardProps) {
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const vibe = useVibe(); // B13d: Normal styles the command line in boring.css (mono 16px); Psycho keeps the inline 11px
  const [denyMsg, setDenyMsg] = useState("");
  const [selectedByQ, setSelectedByQ] = useState<Record<number, string>>({});
  const [otherByQ, setOtherByQ] = useState<Record<number, string>>({});
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [planEditing, setPlanEditing] = useState(false);
  const [planDraft, setPlanDraft] = useState<string | null>(null);

  // One Chat folds F2 (answer) and F3 (deny note), idea-3240: with One Chat on screen its text is typed there, behind a chip this
  // card arms on a click. `vs.onechat.fold.f2` / `.f3` = "0", or no One Chat, keeps the box here.
  const foldId = p.kind === "question" ? "f2" : "f3";
  const foldable = p.kind === "question" ? !p.input?.questions?.length : p.kind !== "plan";
  // Typed in this card's box: it stays here, so a note is never hidden and then sent by a plain Deny.
  const [own, setOwn] = useState(false);
  const folded = useFoldReady(foldId, foldable) && !own;
  const chip = useRef<OneChatChip | null>(null);
  const armedChip = useOneChatArmed().chip;
  const armed = folded && armedChip !== null && armedChip === chip.current;
  const busy = useRef(false);
  const clearChip = () => {
    if (chip.current && getOneChatArmed().chip === chip.current) setOneChatChip(null); // only our own, never a newer one
  };

  // A card can stay mounted while the next request arrives: never carry a draft or feedback across requests.
  useEffect(() => {
    setPlanEditing(false);
    setPlanDraft(null);
    setDenyMsg("");
    setError(null);
    setSelectedByQ({});
    setOtherByQ({});
    setMoreMenuOpen(false);
    setOwn(false);
  }, [p.id]);

  // The chip lives as long as this request is on this card and One Chat is showing.
  useEffect(() => (folded ? clearChip : undefined), [folded, p.id]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const close = (e: MouseEvent) => {
      if (!(e.target as Element | null)?.closest?.("[data-perm-more]")) setMoreMenuOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [moreMenuOpen]);

  const respond = async (requestId: string, response: Record<string, unknown>) => {
    if (busy.current) throw new Error("An answer is already on its way.");
    busy.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await respondToPermission(agentId, requestId, response);
    } finally {
      busy.current = false;
      setSubmitting(false);
    }
  };

  const doRespond = async (requestId: string, response: Record<string, unknown>) => {
    if (busy.current) return;
    clearChip(); // answered with a button instead
    try {
      await respond(requestId, response);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  /** Next One Chat send = this reply, to this request. A failure is One Chat's to show: it puts the text and the chip back. */
  const armChip = (label: string, build: (text: string) => Record<string, unknown>) => {
    if (!foldTarget(foldId)) { setOwn(true); return; } // One Chat went away since the last look: the box is back
    const requestId = p.id;
    chip.current = { label, tone: "blocking", payload: { send: text => respond(requestId, build(text)) } };
    setOneChatChip(chip.current);
    focusOneChat();
  };

  const inputObj = (p.input ?? {}) as Record<string, unknown>;
  const detailObj = (p.detail ?? {}) as Record<string, unknown>;
  const questions = Array.isArray(inputObj.questions)
    ? (inputObj.questions as Array<{
        question?: string;
        header?: string;
        options?: Array<{ label: string; description?: string }>;
      }>)
    : [];
  const planText = typeof inputObj.plan === "string" ? inputObj.plan : undefined;

  const isQuestion = p.kind === "question";
  const isPlan = p.kind === "plan";
  const isMode = p.kind === "mode";
  const isToolPerm = !isQuestion && !isPlan;

  const commandPreview = isToolPerm ? extractCommandPreview(inputObj, detailObj) : null;
  const diffPreview = isToolPerm && !commandPreview ? extractDiffPreview(inputObj, detailObj) : null;
  const genericPreview =
    isToolPerm && !commandPreview && !diffPreview ? extractGenericPreview(inputObj) : null;

  const suggestions: any[] = Array.isArray(p.suggestions) ? p.suggestions : [];

  const allAnswered = areAllQuestionsAnswered(questions, selectedByQ, otherByQ);

  const buildDeny = (note: string) => {
    const msg = note.trim();
    return msg ? { behavior: "deny", message: msg } : { behavior: "deny" };
  };
  const handleDeny = () => void doRespond(p.id, buildDeny(denyMsg));

  const ask = String(p.title ?? p.name ?? "permission");
  const askText = String(p.description || p.title || p.name || "Question");
  const armDeny = () => armChip(`Denying: ${ask}`, buildDeny);
  const armAnswer = () => armChip(`Answering: ${askText}`, text => buildQuestionSubmission(inputObj, questions, { 0: text }, {}));
  const armedHint = armed && (
    <span className="perm-armed-hint" role="status" data-testid="perm-armed-hint">Type it in One Chat, then send. Esc in that box cancels.</span>
  );

  const planActions = orderPlanActions(Array.isArray(p.actions) ? (p.actions as PlanAction[]) : []);
  const planApprovals = planActions.filter((a) => a.behavior === "allow");
  const planDenials = planActions.filter((a) => a.behavior !== "allow");
  const edited = planText !== undefined && planDraft !== null && planWasEdited(planText, planDraft);
  const approvePlan = (a?: PlanAction) =>
    void doRespond(p.id, buildPlanApprove(a, edited ? planDraft! : undefined, inputObj));
  const keepPlanning = () => void doRespond(p.id, buildKeepPlanning(denyMsg, planDenials[0]));

  const handleSuggestion = (suggestion: any) => {
    void doRespond(p.id, { behavior: "allow", updatedPermissions: [suggestion] });
  };

  const handleAllowSession = () => {
    const toolName = p.name ?? p.title;
    const updatedPermissions = suggestions.length > 0
      ? suggestions
      : [{ type: "tool", tool: toolName, behavior: "allow" }];
    void doRespond(p.id, { behavior: "allow", updatedPermissions });
  };

  return (
    <div className="perm NeedsYouHighlight perm-card" data-testid="perm-card">
      <div>
        <div className="perm-head">
          <div className="perm-head-main">
            {isQuestion ? (
              <b data-testid="perm-question-agent-title">{agentName || p.agentName || "Agent"}</b>
            ) : (
              <>
                <b>{p.title ?? p.name}</b>
                {isMode && <span className="chip perm-mode-chip" data-testid="perm-mode-chip">mode change</span>}
                {p.description && <div className="muted small">{p.description}</div>}
              </>
            )}
          </div>
          <div className="perm-more" data-perm-more>
            <button
              type="button"
              className="btn ghost small"
              data-testid="perm-question-more-btn"
              aria-label="More"
              onClick={() => setMoreMenuOpen((v) => !v)}
            >
              ⋯
            </button>
            {moreMenuOpen && (
              <div className="perm-more-menu">
                {isQuestion && (
                  <button
                    type="button"
                    className="btn bad small"
                    data-testid="perm-question-deny-menu-item"
                    disabled={submitting}
                    onClick={() => { setMoreMenuOpen(false); handleDeny(); }}
                  >
                    Deny question
                  </button>
                )}
                <button
                  type="button"
                  className="btn ghost small"
                  data-testid="perm-allow-rules-menu-item"
                  onClick={() => { setMoreMenuOpen(false); setRulesOpen(true); }}
                >
                  Allow rules…
                </button>
              </div>
            )}
          </div>
        </div>
        {rulesOpen && <AllowRulesModal agentId={agentId} onClose={() => setRulesOpen(false)} />}

        {isPlan && planText && (
          planEditing ? (
            <textarea
              className="perm-plan-edit"
              data-testid="perm-plan-edit"
              aria-label="Edit plan"
              value={planDraft ?? planText}
              onChange={(e) => setPlanDraft(e.target.value)}
            />
          ) : (
            <div
              className="perm-plan-body"
              data-testid="perm-plan-body"
            >
              <MarkdownRenderer text={edited ? planDraft! : planText} agentId={agentId} doc />
              {edited && <div className="muted small" data-testid="perm-plan-edited">edited, will be sent on approve</div>}
            </div>
          )
        )}

        {isQuestion && questions.length === 0 && folded && <p className="perm-q-text" data-testid="perm-q-ask">{askText}</p>}

        {isQuestion && questions.length === 0 && !folded && (
          <input
            autoFocus={own}
            className="perm-text-input"
            type="text"
            placeholder="Your answer…"
            value={(selectedByQ[0] as string) ?? ""}
            onChange={(e) => { setOwn(true); setSelectedByQ((prev) => ({ ...prev, [0]: e.target.value })); }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isImeComposing(e) && allAnswered) {
                e.preventDefault();
                void doRespond(p.id, buildQuestionSubmission(inputObj, questions, selectedByQ, otherByQ));
              }
            }}
          />
        )}

        {isQuestion &&
          questions.map((q, qi) => (
            <div key={qi} className="perm-question-item" data-testid={`perm-question-item-${qi}`}>
              <div className="perm-q-head">
                {q.header && (
                  <span className="chip perm-q-header-chip" data-testid={`perm-q-header-${qi}`}>
                    {q.header}
                  </span>
                )}
                {q.question && <span className="perm-q-text">{q.question}</span>}
              </div>
              {Array.isArray(q.options) && q.options.length > 0 ? (
                <div
                  role="radiogroup"
                  className="perm-question-options"
                >
                  {q.options.map((opt, oi) => {
                    const { cleanLabel, recommended } = parseRecommendedOption(opt.label);
                    const isSelected = selectedByQ[qi] === opt.label;
                    return (
                      <button
                        key={opt.label}
                        type="button"
                        data-testid={`perm-q-${qi}-opt-${oi}`}
                        aria-pressed={isSelected}
                        className={`btn small ${isSelected ? "ok on" : "ghost"}`}
                        onClick={() => setSelectedByQ((prev) => ({ ...prev, [qi]: opt.label }))}
                      >
                        {cleanLabel}
                        {recommended && (
                          <span
                            className="badge ok perm-rec-badge"
                            data-testid="perm-recommended-badge"
                          >
                            Recommended
                          </span>
                        )}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    data-testid={`perm-q-${qi}-other-btn`}
                    aria-pressed={selectedByQ[qi] === "__other__"}
                    className={`btn small ${selectedByQ[qi] === "__other__" ? "ok on" : "ghost"}`}
                    onClick={() => setSelectedByQ((prev) => ({ ...prev, [qi]: "__other__" }))}
                  >
                    Other…
                  </button>
                </div>
              ) : (
                <input
                  type="text"
                  className="perm-text-input"
                  data-testid={`perm-q-${qi}-input`}
                  aria-label={q.question || q.header || `Answer for question ${qi + 1}`}
                  placeholder="Your answer…"
                  value={selectedByQ[qi] ?? ""}
                  onChange={(e) => {
                    const val = e.target.value;
                    setSelectedByQ((prev) => ({ ...prev, [qi]: val }));
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isImeComposing(e) && allAnswered) {
                      e.preventDefault();
                      void doRespond(p.id, buildQuestionSubmission(inputObj, questions, selectedByQ, otherByQ));
                    }
                  }}
                />
              )}
              {selectedByQ[qi] === "__other__" && (
                <input
                  type="text"
                  data-testid={`perm-q-${qi}-other-input`}
                  placeholder="Other…"
                  value={otherByQ[qi] ?? ""}
                  onChange={(e) => {
                    const val = e.target.value;
                    setOtherByQ((prev) => ({ ...prev, [qi]: val }));
                    setSelectedByQ((prev) => ({ ...prev, [qi]: "__other__" }));
                  }}
                />
              )}
              {Array.isArray(q.options) && q.options.some((o) => o.description) && (
                <div className="perm-question-descriptions muted small">
                  {q.options.map((opt) => {
                    if (!opt.description) return null;
                    const { cleanLabel } = parseRecommendedOption(opt.label);
                    return (
                      <div key={opt.label}>
                        {cleanLabel}: {opt.description}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ))}

        {commandPreview && (
          <pre
            className="perm-preview-cmd"
            data-testid="perm-preview-cmd"
            style={vibe === "boring" ? undefined : { fontFamily: "monospace", fontSize: 11 }}
          >
            {commandPreview}
          </pre>
        )}

        {diffPreview && (
          <div className="perm-diff-wrap">
            {diffPreview.filePath && (
              <div className="small muted perm-diff-path">
                {diffPreview.filePath}
              </div>
            )}
            {diffPreview.content && (
              <pre
                className="perm-preview-diff"
                data-testid="perm-preview-diff"
                style={{ fontFamily: "monospace", fontSize: 11 }}
              >
                {diffPreview.content.split("\n").map((line, i) => (
                  <span
                    key={i}
                    className="perm-diff-line"
                    style={{ color: line.startsWith("+") ? "var(--mint-t)" : line.startsWith("-") ? "var(--pink-t)" : undefined }}
                  >
                    {line}
                  </span>
                ))}
              </pre>
            )}
          </div>
        )}

        {genericPreview && (
          <pre
            className="perm-preview-input"
            data-testid="perm-preview-input"
            style={{ fontFamily: "monospace", fontSize: 11 }}
          >
            {genericPreview}
          </pre>
        )}
      </div>

      {error && (
        <div
          className="perm-error"
          role="alert"
          data-testid="perm-error"
        >
          {error}
          <button
            className="btn ghost small perm-error-dismiss"
            onClick={() => setError(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {isQuestion ? (
        <div className="perm-actions perm-question">
          {folded ? (
            <button type="button" className="btn ok" data-testid="perm-answer-chat" aria-pressed={armed} disabled={submitting} onClick={armAnswer}>
              Answer in One Chat
            </button>
          ) : (
            <button
              type="button"
              data-testid="perm-question-submit-btn"
              className="btn ok"
              disabled={submitting || !allAnswered}
              onClick={() => void doRespond(p.id, buildQuestionSubmission(inputObj, questions, selectedByQ, otherByQ))}
            >
              Submit
            </button>
          )}
          {armedHint}
        </div>
      ) : isPlan ? (
        <div className="perm-actions perm-plan">
          {planApprovals.length ? (
            planApprovals.map((a) => (
              <button
                key={a.id}
                data-testid="perm-plan-approve"
                className={`btn ${a.intent === "implement" || a.intent === "implement_resume" ? "ok" : "ghost"}`}
                disabled={submitting}
                onClick={() => approvePlan(a)}
              >
                {edited ? `${a.label} (edited)` : a.label}
              </button>
            ))
          ) : (
            <button className="btn ok" data-testid="perm-plan-approve" disabled={submitting} onClick={() => approvePlan()}>
              {edited ? "Approve (edited)" : "Approve"}
            </button>
          )}
          {planText !== undefined && (
            <button
              type="button"
              className="btn ghost"
              data-testid="perm-plan-edit-toggle"
              disabled={submitting}
              onClick={() => { setPlanDraft((d) => d ?? planText); setPlanEditing((v) => !v); }}
            >
              {planEditing ? "Done editing" : "Edit plan, then approve"}
            </button>
          )}
          <div className="perm-plan-actions-row">
            <input
              className="perm-deny-msg"
              data-testid="perm-deny-msg-input"
              type="text"
              style={{ flex: 1, minWidth: 160 }}
              placeholder="Feedback: what should change in the plan?"
              value={denyMsg}
              onChange={(e) => setDenyMsg(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  keepPlanning();
                }
              }}
            />
            <button type="button" className="btn" data-testid="perm-plan-keep-planning" disabled={submitting} onClick={keepPlanning}>
              Keep planning
            </button>
            {!planDenials.length && (
              <button className="btn bad" data-testid="perm-deny-btn" disabled={submitting} onClick={handleDeny}>
                Reject
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="perm-actions">
          {p.actions?.map((a: any) => (
            <button
              key={a.id}
              className={`btn ${a.variant === "danger" ? "bad" : a.behavior === "deny" ? "bad" : "ok"}`}
              disabled={submitting}
              onClick={() => void doRespond(p.id, { behavior: a.behavior === "allow" ? "allow" : "deny", selectedActionId: a.id })}
            >
              {a.label}
            </button>
          ))}
          {!p.actions?.length && (
            <button className="btn ok perm-allow" data-testid="perm-allow-btn" disabled={submitting} onClick={() => void doRespond(p.id, { behavior: "allow" })}>
              Allow
            </button>
          )}
          {suggestions.map((s: any, i: number) => (
            <button
              key={i}
              className="btn ok perm-allow-secondary"
              data-testid="perm-allow-suggestion"
              data-scope={suggestionScope(s)}
              disabled={submitting}
              onClick={() => handleSuggestion(s)}
            >
              {suggestionLabel(s)}
            </button>
          ))}
          {(p.name ?? p.title) && (
            <button
              className="btn ghost perm-allow-secondary"
              data-testid="perm-allow-session"
              disabled={submitting}
              onClick={handleAllowSession}
            >
              Allow for session
            </button>
          )}
          <button className={`btn bad ${folded ? "" : "perm-deny"}`} data-testid="perm-deny-btn" disabled={submitting} onClick={handleDeny}>
            Deny
          </button>
          {folded ? <>
            <button type="button" className="btn bad" data-testid="perm-deny-note-chat" aria-pressed={armed} disabled={submitting} onClick={armDeny}>
              Deny with note…
            </button>
            {armedHint}
          </> : <input
            autoFocus={own}
            className="perm-deny-msg"
            data-testid="perm-deny-msg-input"
            type="text"
            placeholder="Tell the agent what to do instead (optional)…"
            value={denyMsg}
            onChange={(e) => { setOwn(true); setDenyMsg(e.target.value); }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isImeComposing(e)) {
                e.preventDefault();
                handleDeny();
              }
            }}
          />}
        </div>
      )}
    </div>
  );
}
