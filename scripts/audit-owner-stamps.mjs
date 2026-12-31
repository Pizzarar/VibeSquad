#!/usr/bin/env node
// Audit owner "rubber stamp" replies in runner transcripts (PLAN_JUST_SEND_IT S2; S3 re-measures with this).
// Usage: node scripts/audit-owner-stamps.mjs [--dir <path>] [--since <ISO>] [--until <ISO>] [--json] [--waste [--repo <git dir>]]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { costDelta } from '../server/compact-step.mjs';

// ---- Pattern table (single source of truth; S3 reuses this). Matched against the whole
// normalized input (lowercased, trailing punctuation/emoji stripped), first bucket wins. ----
export const BUCKET_PATTERNS = [
  // Test pings from @bug: exclude from stamps.
  ['reply ok', [/^reply ok$/]],
  // Real picks: a choice between options.
  ['real pick', [
    /^(option |go for |go with |pick |take |do |let'?s do |lets do )?\(?[a-d1-9]\)?$/,
    /^(option|go for|go with|pick|take|do|let'?s do|lets do) \(?[a-d1-9]\)?( please)?$/,
  ]],
  // Rubber stamps: approval of something already decided.
  ['rubber stamp', [
    /^(yeah |yep |yup |yes |ok |okay |sure |please )?(send|send it|send it off|go send it|go for a send|go for send|just send it)( please)?$/,
    /^(yeah |yep |yup |ok |okay |sure )?do it$/,
    /^(yes|yeah|yep|yup|ok|okay|sure|k|kk|go|go ahead|approved?|proceed|continue|sounds good|lgtm|looks good|fine)( please)?$/,
    /^(yes|yeah|yep|yup|ok|okay|sure) (go ahead|do it|proceed|please)$/,
  ]],
];
export const TOP_N = 15;
export const MAX_SHORT_WORDS = 4;
export const MAX_OWNER_CHARS = 400;

export function normalize(text) {
  return String(text).trim().toLowerCase().replace(/[\s.!,;:]+$/g, '').replace(/\s+/g, ' ');
}
export function classify(text) {
  const n = normalize(text);
  for (const [bucket, pats] of BUCKET_PATTERNS) if (pats.some((p) => p.test(n))) return bucket;
  return 'other';
}

// First match wins. Clarification cues are anchored to the start of the input.
export const COMMS_PATTERNS = [
  ['misunderstood', 'correction', /^(?:(?:no|actually)[,.! -]+)?(?:i (?:said|meant)|i asked for .+?,? but\b|that(?:'s| is) not what i|not the .+? fix[.!] do this instead|wrong (?:one|file|branch|thing)|you (?:misunderstood|picked the wrong one))\b/],
  ['reversal', 'undo', /^(?:undo (?:it|that|this|the last change)|roll (?:it|that|this) back)\b/],
  ['reversal', 'change-plan', /^(?:(?:no[,.! -]+)?actually|change of plan|no[,.! -]+wait|scratch that|never ?mind|on second thought|stop (?:work|.+? on these)|hold .+? for .+? to)\b/],
  ['presentation', 'clarify', /^(?:huh|what (?:do you mean|does (?:that|this|it) mean)|what(?:'s| is) (?:this|that)$|i (?:don't|do not) (?:get|understand|follow)(?: it| this| that)?|i'm confused|(?:can|could) you clarify|please clarify|clarify (?:this|that|it))\b/],
  ['presentation', 'reformat', /^(?:(?:pls |please )?(?:too long|plain (?:words|english)|shorter|tldr|(?:a )?table (?:pls|please)|(?:in|use) plain (?:words|english))|(?:can|could) you (?:make (?:it|that) shorter|(?:put|show) (?:it|that|this) in a table)|make (?:it|that|this) shorter)\b/],
  ['misunderstood', 'correction', /\b(?:isn't (?:quite )?what i (?:wanted|asked|meant|was (?:asking|looking) for)|not what i was (?:asking|looking) for|i (?:specifically|already) (?:said|asked for)|that's what i was (?:asking|trying to say))\b/],
  ['misunderstood', 'correction', /\bi want to do exactly what i asked\b|^(?:this was (?:supposed|meant) to be|as it is currently i don't think .+? actually)\b/],
  ['reversal', 'change-plan', /^(?:stop work\b|stop (?:all |the )?work(?:ing)?\b|(?:pause|hold) .+? (?:for now|until)\b|(?:let's |we should )?(?:go|switch) back to\b|(?:stage|park) .+? for now\b)|\bstage for now and keep\b/],
  ['presentation', 'clarify', /^(?:am i using (?:it )?wrong|(?:so )?what is going on|(?:can|could) you explain (?:that|this|it|why)|what(?:'s| is) that about|i(?:'m| am) (?:[a-z]+ ){0,2}confused|what does .+? (?:mean|need))\b/],
  ['presentation', 'reformat', /^(?:give me|can (?:i get|you give me)|(?:put|show|write) (?:it|this|that) (?:as|in)) (?:a |one )?(?:short (?:summary|paragraph)|(?:single |brief )?paragraph|table|copyable (?:list|summary))\b|^give me (?:a |the ).{1,30} to copy\b/],
  ['other', 'status', /^(?:(?:ok(?:ay)?|so)[,.]? )?(?:where (?:are )?we at|where do we stand|what(?:'s| is) (?:the |our )?(?:current )?status|any updates?|is the new one good to go|any more work to be done|what(?:'s| is) (?:needed|left) (?:if anything )?from me)\b/],
  ['revise', 'tweak', /\b(?:still (?:doesn't|does not|won't) (?:show up|work|load|open)|still (?:getting cut|clipped|missing)|(?:did|does) not (?:pop|come|show) up|(?:it's|is) (?:off from where|not quite there)|can't .{1,45} at all|(?:make|get) it (?:look|feel) (?:more|less) like|(?:but|and) i want it .{1,55} not (?:on|in|as|into)\b)/],
  ['revise', 'tweak', /\b(?:instead of .{1,55} (?:could|can|should) we|want .{1,35} (?:removed|off|hidden|moved) (?:from|in|on|because)|get the .{1,60} to (?:show|appear) (?:in|on)|(?:with|since) the new .{1,55} we (?:need|should) .{1,55} so we can|keep .{1,40} but i want it)\b/],
  ['perspective', 'new-angle', /\b(?:(?:a )?better way to (?:do|make|handle|get|use)|could it (?:live|work|go) (?:in|on|with)|can it live (?:in|on|with)|(?:should|could) .{1,50} (?:rather|instead of)|(?:how|why) .{1,55} like this .{1,35} how can we|look at .{1,45} (?:look|check) for .{1,30} we (?:might|can|could))\b/],
  ['perspective', 'more-options', /\b(?:do we have .{1,70} for me to .{1,45} or|do we have .{1,55} or (?:a|an|another|something)|(?:what|any) other .{1,35} (?:could|might|can) (?:we|i)|(?:what|how) .{1,55} (?:if not|if we don't already))\b/],
  ['revise', 'tweak', /\b(?:it(?:'s| is) (?:way )?to{1,2} (?:hard|slow|easy|busy|small|big|much|long|short|difficult)|(?:it's|is) just (?:showing|doing|displaying) the .{1,40} (?:but|instead|now)|(?:should|could) .{1,35} feel more like|i want it .{1,45} (?:not on|not in|not as)|(?:off|away) from where i'm (?:trying|clicking)|(?:need|want) a way to .{1,60} not (?:on|in|with) the)\b/],
  ['revise', 'tweak', /\b(?:it (?:did not|didn't) .{1,35} (?:as expected|when i)|which it did not\b|no .{1,30} even on .{1,45} (?:when|after)|(?:still|just) (?:looks?|look) like .{1,45}(?:instead|doesn't feel|doesn't look)|does(?:n't| not) feel like .{1,40} (?:should|want)|(?:cut|get rid of|stop) .{1,30} so much)\b/],
  ['perspective', 'new-angle', /\b(?:how (?:were|did) .{1,50} (?:like this|do it|handle it)|(?:can|could) .{1,45} or do i have to|(?:can|could) we get .{1,35} or a .{1,35} that|(?:or rather|what if) we (?:use|try|keep|do|start)|take a pass on .{1,55} (?:like|to see|for ideas)|(?:think|look) .{1,45} from (?:a|another) .{1,25} (?:point of view|angle|perspective)|think of the .{1,45} so .{1,35} can do it)\b/],
  ['revise', 'tweak', /\b(?:it (?:takes|took) .{1,50} before the .{1,35} (?:comes|loads|shows)|(?:im|i'm) .{1,55} and .{1,20} (?:can't|cannot|don't see) .{1,35} at all|(?:only|just) .{1,35} and i want it|i don't want (?:anything|everything) .{1,40} to be|it (?:keeps?|still) .{1,40} but i want|more so than .{1,30} make it|not (?:working|showing|opening|loading) .{1,45} (?:still|at all|anymore)|(?:isn't|not) (?:exactly|quite) (?:right|there|what i want))\b/],
  ['perspective', 'new-angle', /\b(?:need a way to|have a way to|can we do .{1,40} or|(?:how|what) would .{1,45} work if|(?:look|take a look) .{1,45} (?:help me find|see if we have)|what .{1,45} could (?:we|it) do (?:with|instead))\b/],
  ['revise', 'tweak', /\b(?:is still .{1,25} not (?:up|there|working|showing|in)|(?:isn't|is not|not) (?:showing|popping|coming|loading) up|doesn't .{1,25} like it should|it's just .{1,25} (?:when|before) it should|i (?:can't|cannot) (?:even |really )?(?:get|see|use) .{1,45} (?:anywhere|at all|to work)|are still getting (?:cut|lost)|(?:need|want) .{1,45} dashboard so we can see)\b/],
  ['perspective', 'new-angle', /\b(?:what's a (?:good|better|simpler) way|what's possible (?:with|if)|(?:want|need) to see if we (?:can|could)|think .{1,35} (?:could|would) (?:be better|work better)|(?:can|could) you .{1,30} or do i have to|(?:any|some) .{1,20} ideas .{1,20} (?:for|about|on))\b/],
  ['revise', 'tweak', /\b(?:(?:it's|this is) .{1,40} too much|i just don't want to .{1,40} now|i don't want .{1,45} (?:using|showing|displaying) .{1,25} so long as|feels? .{1,20} too .{1,40} and .{1,20} too|before the screen (?:loads|comes up|boots up)|after .{1,25} it still doesn't .{1,25})\b/],
  ['misunderstood', 'correction', /\b(?:isn't .{1,25} what i had in mind|isn't .{1,25} what i (?:wanted|meant|asked for)|no[,.]? that's not the .{1,35} i meant)\b/],
  ['perspective', 'compare', /\b(?:better at .{1,75} but .{1,50} better at|is .{1,35} better than (?:it|the |our |what)|(?:might|may|it'd|it'll) be better .{1,30} (?:have|keep|put) .{1,35} in one)\b/],
  ['revise', 'tweak', /\b(?:(?:has to be|must be) going wrong|still .{1,16} not .{1,15} up|(?:a lot|much) better .{1,40} (?:but|way too))\b/],
  ['perspective', 'new-angle', /\b(?:any way (?:we|you) can|is there (?:some|a) way we (?:can|could)|any other .{1,45} to think about|(?:try|take) .{1,30} and see (?:how|what)|(?:what|how) else (?:if|could|should|can|would)|(?:work|talk) with .{1,45} to think (?:on|about|through))\b/],
  ['perspective', 'more-options', /\b(?:can we get it or (?:a|another)|(?:other|alternative) .{1,30} (?:could we|we could|could be used)|(?:do|did) we have .{1,60} (?:if not|or could we)|is there a .{1,35} (?:we )?could make)\b/],
  ['perspective', 'new-angle', /\btry and think beyond\b|^(?:think (?:beyond|outside|of a (?:better|different) way)|how (?:else|could we)|is there (?:a|another) (?:better|different|simpler|easier) way|(?:so )?would it be better|why not)\b/],
  ['perspective', 'new-angle', /\b(?:how (?:can|could|do) we (?:make|improve|simplify|avoid|prevent|reduce|think)|is there (?:not )?(?:some|a) way to|what can we do (?:to|about)|think (?:about|on) how (?:we|this)|(?:ideas|thoughts) on how|should we .+? or (?:do we|keep|try)|(?:would|could) .+? be (?:a |any )?(?:better|simpler|easier)|do we .+? or (?:do we|should we))\b/],
  ['perspective', 'new-angle', /^(?:(?:ok|okay|so|well)[,.]? )?(?:how do we (?:get|handle|keep|work|approach)|how (?:can|could|would|should) (?:i|we|you) (?:get|do|work|keep|use|set)|(?:do|can) we have .+? or (?:do|can|could|should)|is there a way|how do you think|what do you think|what other (?:ways|options|ideas)|can (?:i get you to|you) (?:take a look|look at) .+? (?:and|or)|(?:have|get) .+? (?:take a (?:look|pass)|look at it) .+? (?:see|with|or))\b/],
  ['perspective', 'new-angle', /\b(?:help me (?:find|think|figure out) .+? (?:or|if)|(?:give|get) .+? (?:another|a different|a second) (?:look|take|opinion)|(?:take|do) a (?:fresh |second )?(?:look|pass) .+? (?:what|see if|ideas)|need to think (?:of|on|about) (?:a|how)|(?:think|thinking) about how (?:we|to)|(?:what|how) .{1,45} (?:instead|alternatives)\b)/],
  ['perspective', 'compare', /\b(?:take|look at) this .{0,60} and compare it to\b/],
  ['perspective', 'new-angle', /^(?:(?:and )?what about \S|what else\b|(?:try |give me )?another angle\b|(?:play )?devil's advocate\b|what would .+? say\b|(?:(?:open|start|use|try) (?:the |a )?)?conference room\b)/],
  ['perspective', 'more-options', /^(?:(?:any |what (?:are|about) (?:the |my )?|show me (?:the )?)?(?:other|more|different|alternative) options|(?:any|what) alternatives)\b/],
  ['perspective', 'compare', /^(?:(?:(?:can|could) you |please )?compare (?:with|against|them|the two|.+? (?:with|vs\.?|and|to))|(?:how does|how would) .+? compare)\b/],
  ['revise', 'tweak', /^(?:(?:(?:can|could|would) you |pls |please )?(?:revise|adjust|tweak|redo|rework)(?:\s+\S|$)|instead of .+?[, ]+(?:use|try|make|keep|put)\b|change .+? to \S|make (?:it|that|this) (?!so\b|work\b|happen\b)\S)/],
  ['misunderstood', 'correction', /\b(?:that(?:'s| is) what i mean|that's exactly why i (?:asked|wanted)|that's why i asked|(?:not|isn't) (?:quite )?what i (?:asked|want(?:ed)?|meant)|this was (?:supposed|meant) to)\b/],
  ['revise', 'tweak', /\b(?:i (?:still )?(?:want|need) it (?:to be|off |on |in |more|less|[a-z]+er\b)|i don't (?:want|need) (?:it|this|them) (?:to|in|on|now|at all)|(?:need|want) (?:it|this|that) (?:working|changed|moved|fixed|updated|to (?:look|show|feel))|(?:still|only) (?:shows?|showing|looks like)|still (?:can't|don't see)|(?:can|could) (?:you|we) (?:also )?(?:add|put|get|show) .{1,80} (?:on|in|into|next to) the\b|(?:a bit|a little|much|too) (?:more|less) .{1,50} (?:like|than|with|on)\b)\b/],
  ['revise', 'tweak', /\b(?:(?:does|do|did) not (?:show|work|appear|open|load|update|select)|(?:doesn't|don't|didn't) (?:show|work|appear|open|load|update)|can't (?:select|click|open|see|use|get) .{1,70}(?:\b(?:at all|to work|to open|to show)\b)|(?:still|even) (?:not|no longer) (?:showing|working|loading|opening|there)|(?:is|feels|looks) (?:way )?too (?:much|long|busy|small|large|slow|hard|overwhelming)|(?:i|we) (?:don't|do not) like (?:it|this|our|the way)|make (?:the|our|my) .{1,55} (?:more|less|easier|clearer|feel)\b)\b/],
  ['perspective', 'compare', /\b(?:is .{1,65} (?:like|as good as) (?:the|our)|(?:should|could|can) .{1,60} rather .{1,60} and|(?:how|what) .{1,65} (?:or|vs\.?) (?:do we|should we|would it|the other))\b/],
  ['perspective', 'new-angle', /\b(?:is there (?:a |another )?(?:way|tool|option|approach) (?:to|for|we could)|(?:how|where) do (?:i|you|we) .{1,55} (?:again|from here)|(?:think|brainstorm) (?:with .{1,36} )?(?:on|about) (?:this|how|what)|(?:can|could) .{1,48} (?:take a (?:look|pass)|we use instead)|(?:try|need) to (?:think|figure out) (?:of|how|what)|(?:is|would) it (?:better|easier|simpler) (?:to|if)|(?:ideas|suggestions|thoughts) (?:about|on|for))\b/],
  ['revise', 'tweak', /\b(?:(?:it's|is) overwhelming|still need to (?:fix|change|add|remove|move|update)|(?:i|we) (?:still )?(?:need|want) (?:to )?(?:change|fix|remove|simplify|adjust|tweak|replace|trim)|(?:still|even) (?:doesn't|can't|won't|don't)\b|(?:can't|cannot) (?:select|click)\b|(?:it|this) (?:didn't|doesn't|won't) (?:show|work|open|load|update|do)\b)/],
  ['revise', 'tweak', /\b(?:it|this)(?:'s| is) not quite right\b|^(?:this isn't quite right|this feels wrong|(?:it|this) (?:should|needs? to) (?:look|feel|be more|be less)|(?:more|less) .+? like\b|(?:can|could) (?:we|you) (?:make|get) .+? (?:more|less|closer to)\b|(?:can|could) (?:we|you) (?:also )?(?:move|remove|replace)\b)/],
];

const COMMS_SHORTHAND = {
  plz: 'pls', wut: 'what', wat: 'what', u: 'you', dont: "don't", thats: "that's", whats: "what's",
  ahvent: "haven't", tabel: 'table', didnt: "didn't", isnt: "isn't", im: "i'm", its: "it's", cant: "can't", doesnt: "doesn't",
};
const COMMS_SHORTHAND_PATTERN = new RegExp(`\\b(?:${Object.keys(COMMS_SHORTHAND).join('|')})\\b`, 'g');
const COMMS_OPTIONS_QUESTION = /^(?:options|(?:what are|show me) (?:(?:the|my) )?options)(?: (?:pls|please))?$/;
const COMMS_PRESENTATION_WINDOW_MS = 30 * 60_000;
const MAX_COMMS_PRESENTATION_CHARS = 300;

function normalizeCommsText(text) {
  return text.trim().toLowerCase().replace(/[‘’]/g, "'")
    .replace(/\btl\s*;\s*dr\b/g, 'tldr')
    .replace(COMMS_SHORTHAND_PATTERN, (word) => COMMS_SHORTHAND[word])
    .replace(/\s+/g, ' ')
    .replace(/[\s.?!,;:]+$/g, '');
}

export function detectPriorOptions(prevAgentText) {
  if (typeof prevAgentText !== 'string') return false;

  // Strip Markdown wrappers while preserving list markers.
  const text = prevAgentText.replace(/\*\*|__|`/g, '');
  if (/(?:^|\s)--alt(?==|\s)/.test(text)) return true;
  const inline = [...text.matchAll(/\boption\s+([a-z]|\d+)\b/gi)];
  if (new Set(inline.map((match) => match[1].toLowerCase())).size >= 2) return true;

  const labeled = [...text.matchAll(/^[ \t]*(?:>[ \t]*)?(?:[-+*•][ \t]+)?\(?([a-z]|\d+)[).:][ \t]*:?[ \t]+\S/gim)];
  if (new Set(labeled.map((match) => match[1].toLowerCase())).size >= 2) return true;

  // Unlabeled bullets need a choice heading to distinguish them from ordinary lists.
  return /^.*\b(?:options|alternatives|choices)(?: (?:are|include|to consider))?[ \t]*:[ \t]*\n(?:[ \t]*\n)*[ \t]*[-+*•][ \t]+[^\n]+\n[ \t]*[-+*•][ \t]+\S/im.test(text);
}

function commsTimestamp(value) {
  if (typeof value === 'string' && /^\d{11,}$/.test(value.trim())) return Number(value);
  return new Date(value).getTime();
}

export function classifyExplicitCommsFeedback(text) {
  if (typeof text !== 'string') return null;
  const normalized = normalizeCommsText(text).replace(/^(?:(?:ok(?:ay)?|yeah|so|well)[,.!]? )+/, '');
  if (/^i (?:clicked|tapped|opened|went into|tried) .+\b(?:didn't|couldn't) see anything\b/.test(normalized) ||
      /\bkeeps? expand(?:ing)?\b.*\bscroll(?:ing)? forever\b/.test(normalized)) {
    return { bucket: 'other', sub: 'bug-report' };
  }
  if (/\bconsider other\b.*\b(?:was|were) (?:not|never) (?:considered|coniusdered|included|evaluated)\b/.test(normalized)) {
    return { bucket: 'presentation', sub: 'missing-options' };
  }
  return null;
}

export function classifyComms(text, ctx = {}) {
  const other = { bucket: 'other', sub: null };
  if (typeof text !== 'string' || !text.trim()) return other;
  const normalized = normalizeCommsText(text).replace(/^(?:(?:ok(?:ay)?|yeah|so|well)[,.!]? )+/, '');
  const feedback = classifyExplicitCommsFeedback(text);
  if (feedback) return feedback;
  if (ctx.prevAgentAnsweredSame === true) return { bucket: 'presentation', sub: 'repeat-answered' };

  const stamp = classify(text);
  const picking = stamp === 'real pick' && (!/^\(?[a-d1-9]\)?$/.test(normalized)
    || (ctx.prevHadOptions ?? detectPriorOptions(ctx.prevAgentText)));
  if (isDecisionApproval(text) || /^alt:\s*\S/.test(normalized) || (!/\?\s*$/.test(text)
    && (stamp === 'rubber stamp' || picking || /^exactly this(?:$|[.,!]| basically\b)/.test(normalized)
      || /^(?:go for it|continue|(?:yes )?send all)$/.test(normalized)))) {
    return { bucket: 'other', sub: 'approval' };
  }
  if (/^stop work in all lanes\b/.test(normalized)) return { bucket: 'other', sub: 'directive' };
  if (/^whe(?:re'?s|rs) (?:the|teh) usage update at\b/.test(normalized)) return { bucket: 'other', sub: 'status' };
  const gap = ctx.ts == null || ctx.prevAgentTs == null ? 0 : commsTimestamp(ctx.ts) - commsTimestamp(ctx.prevAgentTs);
  const recentPresentation = text.trim().length <= MAX_COMMS_PRESENTATION_CHARS && gap <= COMMS_PRESENTATION_WINDOW_MS;

  if (COMMS_OPTIONS_QUESTION.test(normalized)) {
    const hadOptions = ctx.prevHadOptions ?? (typeof ctx.prevAgentText === 'string'
      ? detectPriorOptions(ctx.prevAgentText) : undefined);
    if (hadOptions === true) return { bucket: 'perspective', sub: 'more-options' };
    if (hadOptions === false && recentPresentation) return { bucket: 'presentation', sub: 'missing-options' };
    return other;
  }

  for (const [bucket, sub, pattern] of COMMS_PATTERNS) {
    if (!pattern.test(normalized)) continue;
    if (bucket === 'presentation' && !recentPresentation) return other;
    return { bucket, sub };
  }
  return other;
}

export const isOwnerInput = (text) =>
  typeof text === 'string' && !text.startsWith('From ') && !text.startsWith('You are ')
  && !isSystemNotice(text) && text.length <= MAX_OWNER_CHARS;
export const wordCount = (text) => text.trim().split(/\s+/).filter(Boolean).length;

function parseArgs(argv) {
  const a = { dir: path.join(os.homedir(), '.vibesquad', 'runner', 'agents'), json: false, waste: false, repo: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dir') a.dir = argv[++i];
    else if (argv[i] === '--since') a.since = Date.parse(argv[++i]);
    else if (argv[i] === '--until') a.until = Date.parse(argv[++i]);
    else if (argv[i] === '--json') a.json = true;
    else if (argv[i] === '--waste') a.waste = true;
    else if (argv[i] === '--repo') a.repo = argv[++i];
  }
  if ((a.since !== undefined && Number.isNaN(a.since)) || (a.until !== undefined && Number.isNaN(a.until))) {
    console.error('bad --since/--until date'); process.exit(2);
  }
  return a;
}

export function audit({ dir, since, until }) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  const r = { transcripts: files.length, ownerInputs: 0, shortInputs: 0, shortToBrainstorm: 0, buckets: {}, topPhrases: {}, stampsByLane: {} };
  const counts = {};
  for (const f of files) {
    let role = null, lane = null;
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type === 'created') { role = e.meta?.role ?? null; lane = e.meta?.lane ?? null; continue; }
      if (e.type !== 'input' || !isOwnerInput(e.text)) continue;
      if ((since !== undefined && e.ts < since) || (until !== undefined && e.ts > until)) continue;
      r.ownerInputs++;
      if (wordCount(e.text) > MAX_SHORT_WORDS) continue;
      r.shortInputs++;
      if (role === 'brainstorm') r.shortToBrainstorm++;
      const b = classify(e.text);
      r.buckets[b] = (r.buckets[b] || 0) + 1;
      if (b === 'rubber stamp') { const l = lane || '(none)'; r.stampsByLane[l] = (r.stampsByLane[l] || 0) + 1; }
      const k = normalize(e.text);
      ((counts[b] ||= {})[k] = (counts[b][k] || 0) + 1);
    }
  }
  for (const b of Object.keys(counts)) r.topPhrases[b] = Object.entries(counts[b]).sort((x, y) => y[1] - x[1]).slice(0, TOP_N);
  return r;
}

// ================= S2b waste report (buckets 2-4) =================
// VS system notices and VS-forwarded reports arrive as plain `input` events (many even carry
// owner:true), so they are told apart by prefix. Keep this list in one place.
export const SYSTEM_PREFIXES = [
  /^You are idle with open work:/, /^restart-done:/i, /^Report to Overlord \(rn-/, /^Restart request rr-/,
  /^\[Decision Desk\]/, /^\[Owner playtest\b/i, /^Watch w-[0-9a-f]+ (?:complete|finished|stall)\b/,
  /^Verdicts \(read in code from each agent's own /, /^Lane \S+ went idle again on /,
  /^New team log event/, /^Idea sent over/, /^Report to ★/, /^Context check:/, /^Your Art Director/,
  /^Wrap up:/, /^Your reply (was|got) (cut|truncated)/, /^Reply truncated/, /^\(Resend/, /^restart complete/i,
];
export const isSystemNotice = (t) => SYSTEM_PREFIXES.some((p) => p.test(t));
// Decision-card approvals generated by UI button clicks (src/decisionLogic.ts:116 approvalText: `Approved: ${action}. Go ahead.`).
// These are owner go-signals, not relayed agent reports, even though an action containing a commit sha
// or verdict would match REPORT_HEAD + REPORT_EVIDENCE.
export const DECISION_APPROVAL = /^Approved: [\s\S]*Go ahead\.\s*$/;
export const isDecisionApproval = (t) => typeof t === 'string' && DECISION_APPROVAL.test(t);
// An agent report: "<Agent> ... report/PASS/merged ..." with evidence (run id, commit hash, verdict).
export const REPORT_HEAD = /^(@[\w-]+\b|[A-Z][\w★]*( [A-Z][\w★]*)?( \([^)]*\))?( lead| Buddy)?\s*(→[^:]{0,40})?(:|\sreport\b|\shere\b))/;
export const REPORT_EVIDENCE = /\b(PASS|FAIL|merged|DONE)\b|rn-[0-9a-f]{8,}|\b[0-9a-f]{7,9}\b/;
export const isAgentReport = (t) => !isSystemNotice(t) && !isDecisionApproval(t) && REPORT_HEAD.test(t) && REPORT_EVIDENCE.test(t);

import { LEAD_HANDOFF_MIN_TOKENS } from '../server/identity.mjs';
export { LEAD_HANDOFF_MIN_TOKENS };
export const FIXTURE_CWD = /handoff-test/;
export const FIX_UNIT = /(fix|followup|hotfix|regress|redo)/;
export const FIX_WINDOW_MS = 24 * 3600 * 1000;
export const isReviewer = (profile, firstInput) => /review/i.test(profile || '') || /ROLE:\s*review|^Review|read-only/i.test((firstInput || '').slice(0, 200));
export function unitOf(text) { const m = (text || '').match(/\b(unit-[a-z0-9][a-z0-9-]*)/); return m ? m[1] : null; }

const FAST_LOAD_RUN_TYPE_RE = /"type"\s*:\s*"(?:created|output|status|usage|input)"/;
// LogStore writes { seq, ts, type, ... }; match only a leading top-level numeric ts without parsing the line.
const FAST_TOP_TS_RE = /^\{\s*(?:"seq"\s*:\s*\d+\s*,\s*)?"ts"\s*:\s*(\d+(?:\.\d+)?)\s*[,}]/;

export function extractTopLevelTs(line) {
  const m = FAST_TOP_TS_RE.exec(line);
  if (m) return Number(m[1]);
  if (!line.includes('"ts"')) return null;
  try {
    const ts = JSON.parse(line)?.ts;
    return typeof ts === 'number' && Number.isFinite(ts) ? ts : null;
  } catch {
    return null;
  }
}

export function applyRunEvent(run, e) {
  if (e.type === 'created') { run.ts = e.ts; run.cwd = e.cwd || ''; Object.assign(run, { role: e.meta?.role, lane: e.meta?.lane, team: e.meta?.team, profile: e.meta?.profile, title: e.meta?.title, labels: e.meta?.labels || {} }); }
  else if (e.type === 'output') run.outputs++;
  else if (e.type === 'status') { run.lastStatus = e.status || e.state || run.lastStatus; run.endTs = e.ts; }
  else if (e.type === 'usage') run.maxCtx = Math.max(run.maxCtx, e.contextTokens || 0);
  else if (e.type === 'input') run.inputs.push(e);
  if (e.ts) run.endTs = Math.max(run.endTs || 0, e.ts);
}

export function loadRuns(dir) {
  const runs = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl'))) {
    const run = { id: f.replace(/\.jsonl$/, ''), outputs: 0, maxCtx: 0, inputs: [] };
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line) continue;
      if (!FAST_LOAD_RUN_TYPE_RE.test(line)) {
        const ts = extractTopLevelTs(line);
        if (ts) run.endTs = Math.max(run.endTs || 0, ts);
        continue;
      }
      let e; try { e = JSON.parse(line); } catch { continue; }
      applyRunEvent(run, e);
    }
    if (run.ts) runs.push(run);
  }
  return runs;
}

// (2) owner-as-relay. strict = carries the runner's owner:true marker (human UI path, since 2026-11-07T17:56Z).
// Older inputs have no marker, so an unmarked report-shaped input could equally be an agent `send`: upper bound only.
export function relayBucket(runs, { since, until } = {}) {
  const r = { strict: 0, unmarkedUpperBound: 0, systemOrForwardedExcluded: 0, strictExamples: [] };
  for (const run of runs) {
    if (run.role !== 'brainstorm' && run.role !== 'lead') continue;
    for (const e of run.inputs) {
      if ((since !== undefined && e.ts < since) || (until !== undefined && e.ts > until)) continue;
      if (typeof e.text !== 'string' || e.text.startsWith('From ') || e.text.startsWith('You are ')) continue;
      if (isSystemNotice(e.text) || isDecisionApproval(e.text)) { r.systemOrForwardedExcluded++; continue; }
      if (!isAgentReport(e.text)) continue;
      if (e.owner) { r.strict++; r.strictExamples.push(e.text.slice(0, 40)); } else r.unmarkedUpperBound++;
    }
  }
  return r;
}

// (3) unneeded handoffs + lead churn per lane.
export function handoffBucket(runs, { since, until } = {}) {
  const byId = new Map(runs.map((x) => [x.id, x]));
  const leads = runs.filter((x) => x.role === 'lead');
  const fixtures = leads.filter((x) => FIXTURE_CWD.test(x.cwd));
  const real = leads.filter((x) => !FIXTURE_CWD.test(x.cwd) && !(since !== undefined && x.ts < since) && !(until !== undefined && x.ts > until));
  const r = { leadRuns: leads.length, fixtureRuns: fixtures.length, handoffs: { total: 0, under100k: 0, atOrOver100k: 0, predecessorUnknown: 0 }, byTrigger: {}, churn: {} };
  for (const x of real) {
    const from = x.labels['vs.handoff-from'];
    const lane = `${x.team}/${x.lane}`;
    const c = (r.churn[lane] ||= { runs: 0, handoffSuccessors: 0, freshSpawns: 0, thinRuns: 0, under100k: 0 });
    c.runs++; from ? c.handoffSuccessors++ : c.freshSpawns++;
    if (x.outputs < 5) c.thinRuns++;
    if (!from) continue;
    r.handoffs.total++;
    const trig = x.labels['vs.handoff-trigger'] || '?';
    const p = byId.get(from);
    const k = !p || !p.maxCtx ? 'predecessorUnknown' : p.maxCtx < LEAD_HANDOFF_MIN_TOKENS ? 'under100k' : 'atOrOver100k';
    r.handoffs[k]++;
    if (k === 'under100k') c.under100k++;
    (r.byTrigger[trig] ||= { under100k: 0, atOrOver100k: 0, predecessorUnknown: 0 })[k]++;
  }
  // Fixture runs per lane, so the hub's 31 are explained rather than hidden.
  r.fixtureByLane = {};
  for (const x of fixtures) { const lane = `${x.team}/${x.lane}`; r.fixtureByLane[lane] = (r.fixtureByLane[lane] || 0) + 1; }
  return r;
}

// (4) fixers passed around. Only implementers count: runner profile/labels first, text as fallback.
// Non-implementer profiles (reviewers, digests, art duet, leads) and non-implementing jobs are excluded.
export const NON_IMPL_PROFILE = /^(Review|Pre-check|Art Painter|Art Director|UX Review(?:er)?|Lead)\b/i;
export const NON_IMPL_JOB = /\b(re-?review|review|verify|triage|scout|pre-?check|smoke|digest|audit|baseline|probe|painter|director)\b/i;
export const NON_IMPL_TEXT = /^(You are a digest agent|TASK:\s*review|Read-only|READ-ONLY)|ROLE:\s*review/i;
export function isImplementer(run) {
  if (run.role !== 'worker') return false;
  if (run.labels?.digestFor) return false;
  if (NON_IMPL_PROFILE.test(run.profile || '')) return false;
  const job = run.labels?.job || run.title || '';
  if (NON_IMPL_JOB.test(job) && !/\bfix/i.test(job)) return false;
  return !NON_IMPL_TEXT.test((run.inputs[0]?.text || '').slice(0, 200));
}

// Why did unit get a second implementer? Classes, in waste priority order (the unit's class is its worst one).
export const FIXER_CLASSES = ['respawn after stall', 'duplicate dispatch', 'lead re-dispatch', 'review-fix round', 'follow-up'];
export const STALLED_STATUS = /^(queued|starting|running)$/;
export const REDISPATCH_GAP_MS = 3600 * 1000;
const normJob = (r) => (r.labels?.job || r.title || '').toLowerCase().replace(/^.*·\s*/, '').trim();
export function classifySuccessor(pred, succ) {
  const stalled = pred.outputs === 0 || STALLED_STATUS.test(pred.lastStatus || '');
  if (stalled) return 'respawn after stall';
  if (normJob(pred) && normJob(pred) === normJob(succ)) return 'duplicate dispatch';
  const job = succ.labels?.job || succ.title || '';
  const txt = (succ.inputs[0]?.text || '').slice(0, 300);
  if (/\b(fix\w*|finding\w*|nits?|review)\b/i.test(job) || /review (found|finding|fix)|findings|\bFAIL\b/i.test(txt)) return 'review-fix round';
  if (succ.ts < (pred.endTs || pred.ts) + 60000) return 'duplicate dispatch';
  if (!/rebase/i.test(job) && succ.ts - (pred.endTs || pred.ts) > REDISPATCH_GAP_MS) return 'lead re-dispatch';
  return 'follow-up';
}

// A unit named only in prose ("read merged unit-x") is not this worker's unit: require a branch/worktree/task cue.
export function ownUnitFromText(text) {
  const head = text.slice(0, 600);
  const m = head.match(/(?:branch|worktree|task)[\s`:]*\(?`?(unit-[a-z0-9][a-z0-9-]*)/i) || head.slice(0, 200).match(/`(unit-[a-z0-9][a-z0-9-]*)`/);
  return m ? m[1] : null;
}

// merges = [{ts, branch}] (first-parent merges with mainline back-merges excluded; null branch means unattributed).
export function fixerBucket(runs, merges = []) {
  const units = {};
  for (const x of runs) {
    if (!x.inputs[0] || !isImplementer(x)) continue;
    const u = unitOf(x.labels?.job || x.title || '') || ownUnitFromText(x.inputs[0].text || ''); if (!u) continue;
    const e = (units[u] ||= { runs: [], workers: new Set(), lanes: new Set(), firstTs: x.ts });
    e.runs.push(x); e.workers.add(x.id); if (x.lane) e.lanes.add(x.lane); e.firstTs = Math.min(e.firstTs, x.ts);
  }
  const r = { unitsSeen: Object.keys(units).length, multiWorker: [], laneBounce: [], fixAfterMerge: [], classes: Object.fromEntries(FIXER_CLASSES.map((c) => [c, []])), successorClasses: Object.fromEntries(FIXER_CLASSES.map((c) => [c, 0])) };
  const attributedMerges = merges.filter((m) => m.branch !== null);
  r.mergeAttribution = { attributed: attributedMerges.length, unattributed: merges.length - attributedMerges.length };
  for (const [u, e] of Object.entries(units)) {
    if (e.workers.size >= 2) {
      r.multiWorker.push([u, e.workers.size]);
      const rs = e.runs.sort((a, b) => a.ts - b.ts);
      const cls = rs.slice(1).map((s, i) => classifySuccessor(rs[i], s));
      cls.forEach((c) => r.successorClasses[c]++);
      const worst = FIXER_CLASSES.find((c) => cls.includes(c));
      r.classes[worst].push(u);
    }
    if (e.lanes.size >= 2) r.laneBounce.push([u, [...e.lanes].join(',')]);
    if (FIX_UNIT.test(u)) {
      const base = u.replace(/-?(fix|followup|hotfix|regress|redo)\w*/g, '').replace(/-+$/, '');
      const hit = attributedMerges.find((m) => m.branch !== u && e.firstTs - m.ts >= 0 && e.firstTs - m.ts <= FIX_WINDOW_MS && base.length > 8 && (m.branch.startsWith(base) || base.startsWith(m.branch)));
      if (hit) r.fixAfterMerge.push([u, hit.branch]);
    }
  }
  r.multiWorker.sort((a, b) => b[1] - a[1]);
  return r;
}

const MAINLINE_BRANCHES = ['master', 'main'];
const BACK_MERGE_RE = /^Merge (?:(?:remote-tracking )?branch '(?:[^/'\s]+\/)?(?:main|master)'|(?:origin\/)?(?:main|master)(?=[\s:,(]|$))/i;
const BATCH_BRANCH_RE = /^Merge ([A-Za-z0-9][A-Za-z0-9._/-]*[-/][A-Za-z0-9._/-]*[A-Za-z0-9])(.*)$/i;
const BATCH_SUFFIX_RE = /^(?:$|:|\s+into\b|\s+\((?:[0-9a-f]{7,64}|idea-\d+|@[^)]+)\)|\s+(?:\+\s*)?[0-9a-f]{7,64}(?=:|$|\s+(?:into\b|\()))/i;
const BATCH_FOLLOWUP_RE = /^\s+(?:[\w.-]+\s+)*(?:fix|delta)\s+(?:\([0-9a-f]{7,64}\)|[0-9a-f]{7,64}|\(@[^)]+\))(?=\s|$)/i;
const AMBIGUOUS_MERGE_PREFIX_RE = /^Merge (?:@[A-Za-z0-9._-]+\s+)?(?:(?:branch|worktree)(?=[\s:/-]|$)|idea-\d+(?=[\s:,(]|$))/i;

function normalizeMergeSubject(subject) {
  // Strip leading tags such as `[batch]` or `(@usa usa-108)`.
  return String(subject ?? '').trim().replace(/^(?:(?:\[[^\]]+\]|\(@[^)]+\))\s+)+/, '');
}

export function parseMergeBranch(subject) {
  const s = normalizeMergeSubject(subject);
  if (BACK_MERGE_RE.test(s)) return null;
  const quotedBranch = /^Merge branch '([^'\s]+)'(?=[\s:,(]|$)/i.exec(s)?.[1]
    ?? /^Merge remote-tracking branch '[^/'\s]+\/([^'\s]+)'(?=[\s:,(]|$)/i.exec(s)?.[1];
  if (quotedBranch) return quotedBranch;
  // Idea IDs and branch/worktree prose do not identify a source ref by themselves.
  if (AMBIGUOUS_MERGE_PREFIX_RE.test(s)) return null;
  const batch = BATCH_BRANCH_RE.exec(s);
  return /^Merge commit '([0-9a-f]{7,64})'(?=[\s:,(]|$)/i.exec(s)?.[1]
    ?? /^Merge commit ([0-9a-f]{7,64})(?=[\s:,(]|$)/i.exec(s)?.[1]
    ?? /^Merge @[A-Za-z0-9._-]+\s+([A-Za-z0-9][A-Za-z0-9._-]*-[A-Za-z0-9._-]*[A-Za-z0-9])(?=[:\s,]|$)/i.exec(s)?.[1]
    ?? /^Merge @[A-Za-z0-9._-]+(?:\s+(?!(?:branch|worktree)(?=\s))[^(\s]+)*\s+\(([A-Za-z0-9][A-Za-z0-9._/-]*)\)(?=[:\s,]|$)/i.exec(s)?.[1]
    // Batch subjects put the branch before a summary, target, or commit ID.
    ?? (batch && (BATCH_SUFFIX_RE.test(batch[2]) || BATCH_FOLLOWUP_RE.test(batch[2])) ? batch[1] : null)
    ?? /^Merge pull request #\d+ from [^/\s]+\/(\S*[^\s.,:;)])/.exec(s)?.[1]
    ?? null;
}

export function resolveMergeRef(repo) {
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  const tip = (ref) => {
    try {
      return git('rev-parse', '--verify', '--quiet', ref + '^{commit}');
    } catch { return null; }
  };
  for (const branch of MAINLINE_BRANCHES) {
    const remote = 'refs/remotes/origin/' + branch;
    const remoteTip = tip(remote);
    if (!remoteTip) continue;
    const local = 'refs/heads/' + branch;
    const localTip = tip(local);
    if (localTip && localTip !== remoteTip) {
      try {
        git('merge-base', '--is-ancestor', remoteTip, localTip);
        return local;
      } catch { /* stale or divergent local mainline: use the upstream history */ }
    }
    return remote;
  }
  return ['refs/heads/master', 'refs/heads/main', 'HEAD'].find((ref) => tip(ref)) ?? null;
}

export function gitMerges(repo) {
  const ref = resolveMergeRef(repo);
  if (!ref) return [];
  try {
    const out = execFileSync('git', ['-C', repo, 'log', ref, '--first-parent', '--merges', '--format=%ct %s'], {
      encoding: 'utf8',
      maxBuffer: 1 << 26,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.split('\n').map((l) => {
      const m = /^(\d+) (.*)$/.exec(l);
      if (!m) return null;
      const branch = parseMergeBranch(m[2]);
      if (branch === null && BACK_MERGE_RE.test(normalizeMergeSubject(m[2]))) return null;
      return { ts: +m[1] * 1000, branch };
    }).filter(Boolean);
  } catch { return []; }
}

// ================= S6 bucket 5: fix offered as a question =================
// An agent output whose closing paragraphs ask permission for a fix/step it could just have done.
// Not counted: real owner choices (an A/B option list with no stated lean) and risky-step confirmations.
export const OFFER_PATTERNS = [
  /\b(want me to|do you want me to|would you like me to|should i|shall i|can i|ok(ay)? if i)\b[^?]*\?/,
  /\b(ok(ay)?|good|fine) with (that|this|it)\?/,
  /\bgo on (spawning|sending|writing|fixing|dispatching)\b[^?]*\?/,
  /\bsend (it|m\d+|p\d+[a-z]?|this|that)\?/,
  /\b(say so|say the word)\b[^.]{0,40}\b(i'?ll|i will|and i)\b/,
  /\bi can [^.?]{1,100} if you('d| would)? (like|want|prefer)\b/,
  /\bif you want( it| that)?( done)?( now)?,? (i can|i'?ll)\b/,
];
// Money terms use word boundaries so `buy`/`purchase` catches "buy the domain" and "domain purchase"
// without matching `buyer` or plain "domains list" docs.
export const RISKY_STEP = /\b(delete|deleting|force[- ]?push|release|publish|sign(ing)?|overwrite|reset --hard|wipe|drop (the )?(table|branch)|replace the app|pay|spend|cost|purchas\w*|buy|buys|buying|bought|(domain|domains) (purchase|registration|renewal)|register (a |the )?domains?|renew (a |the )?domains?)\b/i;
export const OPTION_LIST = /(^|\n)\s*(?:[-*\d.]+\s*)?(?:\*\*)?\(?[a-c][).]\)?(?:\*\*)?[\s:]/gi;
export const STATED_LEAN = /\bi (still |strongly )?(lean|recommend|suggest|propose)|\bmy (pick|recommendation)|\bi'd (go|pick|choose|send|give|keep)\b/i;
export function offersFix(text) {
  if (typeof text !== 'string') return false;
  const t = text.trim();
  if (t.length < 40) return false;
  const close = t.slice(-450).split(/\n\s*\n/).slice(-2).join(' ');
  // A question that restarts with ", or ..." / "or should I ..." offers alternatives = a real choice, not a fix offer.
  const hit = OFFER_PATTERNS.map((p) => close.toLowerCase().match(p)).find((m) => m && !(m[0].endsWith('?') && /,\s*or\b|\bor (should|do you|would you|want|shall)\b/.test(m[0])));
  if (!hit) return false;
  if (RISKY_STEP.test(close)) return false;
  const tail = t.slice(-900);
  if ((tail.match(OPTION_LIST) || []).length >= 2 && !STATED_LEAN.test(tail)) return false;
  return true;
}

// Lean-ask: the agent ends by asking the owner to confirm something it already has a lean on ("my leans are above",
// "Lean: ... Run the spike?"), or a failed inbox archive/triage (403) that ends in an owner ask. Not counted: asks about
// scope changes, public actions, money or deletes (RISKY_STEP + LEAN_SKIP), or anything offersFix already counts.
export const LEAN_MARK = /(?<!\bno )\blean(s|ing)?\b|\bmy (pick|recommendation)\b|\bi (recommend|suggest)\b/i;
export const LEAN_ASK_PATTERNS = [
  /\b(still )?needs? your (call|ok|go|decision)\b/i,
  /^[^\n]{0,12}\b(run|send|spawn|start|dispatch|go ahead with|queue|park)\b[^.?\n]{0,60}\?\s*$/im,
];
export const BLOCKED_MARK = /\b403\b|only (answers|accepts)[^.]{0,50}(app|desktop) window|no archive command/i;
export const BLOCKED_ASK = /\b(please|can you) (archive|close|triage|accept|reject)\b|\bneeds? your call\b/i;
export const LEAN_SKIP = /\b(scope|public|publicly|push(ing)? to|money|budget|spend|paid|cost|delet\w*|remove all)\b|\$\d/i;
export function leanAsk(text, skipOffersFix = false) {
  if (typeof text !== 'string') return false;
  const t = text.trim();
  if (t.length < 40 || (!skipOffersFix && offersFix(t))) return false;
  const tail = t.slice(-900), close = t.slice(-450).split(/\n\s*\n/).slice(-2).join('\n');
  if (RISKY_STEP.test(close) || LEAN_SKIP.test(close)) return false;
  const ask = LEAN_ASK_PATTERNS.some((p) => p.test(close));
  if (ask && LEAN_MARK.test(tail)) return true;
  return BLOCKED_MARK.test(tail) && BLOCKED_ASK.test(close);
}

// Dedupe key text: the asked question itself (first OFFER_PATTERNS match in the closing paragraphs; else the last 150 chars,
// for lean-asks), lowercased, digits -> #, hex ids (8+ chars) -> ~, whitespace/punctuation runs -> one space.
// So a loop that re-asks the same question amid changing status text/counts/ids still collapses; a different question does not.
export function normalizeAsk(text) {
  const t = String(text).trim();
  const close = t.slice(-450).split(/\n\s*\n/).slice(-2).join(' ').toLowerCase();
  let best = null;
  for (const p of OFFER_PATTERNS) { const m = close.match(p); if (m) { best = m; break; } }
  // Stock closers ("Send it?", "ok with that?", "if you want, I can") say nothing about WHAT is asked, so a short match
  // is keyed together with ~150 chars before it (suffix closers) and ~150 after it (prefix lead-ins like "if you want, I can"),
  // so two different plans both ending "Send it?", or two different offers after "if you want, I can", stay separate.
  const raw = !best ? t.slice(-150) : best[0].length >= 60 ? best[0] : close.slice(Math.max(0, best.index - 150), best.index + best[0].length + 150);
  return raw.toLowerCase().replace(/\b[0-9a-f]{8,}\b/g, '~').replace(/\d+/g, '#').replace(/[^a-z#~]+/g, ' ').trim();
}
const utcDay = (ts) => { try { return new Date(ts).toISOString().slice(0, 10); } catch { return 'unknown'; } };
// Days whose agent-output count is under 25% of the median: idle (caps, no merges) or a logging gap. The first and last
// UTC day of the window are usually partial, so they stay out of the median and are never flagged (needs 3+ full days).
// Only real day keys count: outputs with a missing/invalid ts land under 'unknown' and must not act as the last day.
const isDayKey = (k) => /^(\d{4}-)?\d{2}-\d{2}$/.test(k);
export const partialEdgeDays = (perDay) => { const d = Object.keys(perDay).filter(isDayKey).sort(); return d.length > 1 ? [d[0], d[d.length - 1]] : []; };
export function lowDays(perDay) {
  const edges = new Set(partialEdgeDays(perDay));
  const days = Object.keys(perDay).filter(isDayKey).sort().filter((d) => !edges.has(d));
  if (days.length < 3) return [];
  const v = days.map((d) => perDay[d]).sort((a, b) => a - b);
  const med = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
  return days.filter((d) => perDay[d] < med * 0.25);
}

const FAST_FIX_OFFER_TYPE_RE = /"type"\s*:\s*"(?:created|output)"/;

export function createFixOfferAccumulator({ since, until } = {}) {
  const r = { total: 0, raw: 0, collapsed: 0, topRepeater: null, leanAsks: 0, outputs: 0, perDay: {}, byLane: {}, byRole: {}, byLaneRole: {}, examples: [] };
  const seen = new Set(), rawByAgent = {}, repeatsByAgent = {};
  return {
    addOutput(agent, meta, e) {
      if (e.type !== 'output' || typeof e.text !== 'string') return;
      if ((since !== undefined && e.ts < since) || (until !== undefined && e.ts > until)) return;
      r.outputs++;
      const day = utcDay(e.ts);
      r.perDay[day] = (r.perDay[day] || 0) + 1;
      const kind = offersFix(e.text) ? 'fix-offer' : leanAsk(e.text, true) ? 'lean-ask' : null;
      if (!kind) return;
      const lane = meta.lane || '(none)', role = meta.role || '(none)', lr = `${lane}/${role}`;
      r.raw++;
      rawByAgent[agent] = (rawByAgent[agent] || 0) + 1;
      const key = `${lane}|${agent}|${day}|${normalizeAsk(e.text)}`;
      if (seen.has(key)) { r.collapsed++; repeatsByAgent[agent] = (repeatsByAgent[agent] || 0) + 1; return; }
      seen.add(key);
      if (kind === 'lean-ask') r.leanAsks++;
      r.total++;
      r.byLane[lane] = (r.byLane[lane] || 0) + 1;
      r.byRole[role] = (r.byRole[role] || 0) + 1;
      r.byLaneRole[lr] = (r.byLaneRole[lr] || 0) + 1;
      r.examples.push({ kind, run: agent, lane, role, ts: e.ts, tail: e.text.trim().slice(-200) });
    },
    finish() {
      const top = Object.entries(repeatsByAgent).sort((a, b) => b[1] - a[1])[0];
      if (top) r.topRepeater = { agent: top[0], repeats: top[1], raw: rawByAgent[top[0]] };
      return r;
    },
  };
}

// Headline total counts a repeated ask once per (lane, agent, normalized text, UTC day); `raw` keeps every hit.
export function fixOfferBucket(dir, { since, until } = {}) {
  const acc = createFixOfferAccumulator({ since, until });
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl'))) {
    const agent = f.replace(/\.jsonl$/, '');
    let meta = {};
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line || !FAST_FIX_OFFER_TYPE_RE.test(line)) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type === 'created') { meta = e.meta || {}; continue; }
      acc.addOutput(agent, meta, e);
    }
  }
  return acc.finish();
}

// ================= O7 bucket 6: unrouted ops =================
// Lead/handoff messages that mention a server restart, a runtime sync, or a Gotchas-style blocker
// (OPS_MENTION) but were never routed to the Overlord (`vs send`) or @bug (`vs inbox add --lane
// bug-chaser`) within the window. Report-only: no blocking, no penalties. Audit key `unrouted-ops:<date>`.
export const OPS_MENTION_PATTERNS = [
  /\bneeds? (a )?(server )?restart\b/i,
  /\brestart (the )?(vs |vibesquad )?(server|runner)\b/i,
  /\bruntime sync\b/i,
  /\bsync (the )?runtime\b/i,
  /\buntracked files?\b/i,
  /\bnode_modules junction\b/i,
];
// Negated / already-routed / instructional phrasing is not an unrouted ops blocker.
export const OPS_NEGATE = /\b(didn'?t|did not|don'?t|do not|no need to|without|waiting on (?:the )?(?:Hub|Overlord)\w*|checking how)\b/i;
// `flaky` counts only as a Gotchas blocker, not a passing/solo-rerun dismissal or a speculative re-run.
const FLAKY = /\bflaky\b/i;
const FLAKY_DISMISS = /\b(known flaky|solo reruns?|on rerun|in a row|on its own|pass(?:ed|es|ing)|whether it'?s flaky|if it'?s flaky)\b|\b\d+\s*\/\s*\d+\b/i;
export const isOpsMention = (text) => {
  if (typeof text !== 'string') return false;
  if (OPS_NEGATE.test(text)) return false;
  if (OPS_MENTION_PATTERNS.some((p) => p.test(text))) return true;
  return FLAKY.test(text) && !FLAKY_DISMISS.test(text);
};
// A route to @bug: `vs inbox add --lane bug-chaser` (any flag order, `node cli/vs.mjs`, `@bug`/`bug`).
const INBOX_ADD_RE = /\bvs(?:\.mjs)?\s+inbox\s+add\b[^\n]*--lane[=\s]+['"]?@?bug(?:-chaser)?\b/i;
// Routing tool events may sit just outside the mention window: allow a slack margin around [since, until].
const ROUTE_SLACK_MS = 3600 * 1000;
const BUG_LANES = new Set(['bug-chaser', 'bug-runner']);
// A route to the Overlord: an MCP send tool whose recipient is an Overlord run, or a CLI `vs send <overlordId>`.
function sendToOverlord(e, overlordIds) {
  if (e.type !== 'tool') return false;
  if (/send/i.test(String(e.name || ''))) {
    const inp = e.input || {};
    const to = inp.id ?? inp.agentId ?? inp.to;
    if (typeof to === 'string' && overlordIds.has(to)) return true;
  }
  const cmd = e.input?.command || e.input?.text || '';
  if (typeof cmd === 'string') {
    const m = cmd.match(/(?:^|[\s;&|])(?:node\s+[^\s]*vs\.mjs|vs)\s+send\s+(\S+)/i);
    if (m && overlordIds.has(m[1])) return true;
  }
  return false;
}
// The only input text we scan is the handoff packet's Judgment/Gotchas tail (Recent team log and the
// brainstorm summary live outside it, and regular incoming messages are skipped entirely).
function handoffOpsText(text) {
  if (typeof text !== 'string') return null;
  const begin = text.indexOf('--- BEGIN HANDOFF PACKET');
  if (begin < 0) return null;
  const end = text.indexOf('--- END HANDOFF PACKET', begin);
  if (end < 0) return null;
  const packet = text.slice(begin, end);
  const j = packet.indexOf('## Judgment');
  const g = packet.indexOf('### Gotchas');
  const start = j >= 0 ? (g >= 0 ? Math.min(j, g) : j) : g;
  if (start < 0) return null;
  return packet.slice(start);
}
export function unroutedOpsBucket(dir, { since, until, now = Date.now() } = {}) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  // Pass 1: run metadata + Overlord (hub lead) run ids per team (role=lead on the hub lane, i.e. lane === team).
  const meta = new Map();
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type === 'created') { meta.set(f.replace(/\.jsonl$/, ''), { role: e.meta?.role, lane: e.meta?.lane, team: e.meta?.team }); break; }
    }
  }
  const overlordByTeam = new Map();
  for (const [id, m] of meta) {
    if (m.role === 'lead' && m.lane && m.lane === m.team) {
      let s = overlordByTeam.get(m.team);
      if (!s) overlordByTeam.set(m.team, (s = new Set()));
      s.add(id);
    }
  }
  // Pass 2: feature-lane leads' ops mentions, suppressed when the run routed to Overlord/@bug in the window.
  const r = { total: 0, mentions: 0, routed: 0, byLane: {}, examples: [], auditKey: 'unrouted-ops:' + new Date(now).toISOString().slice(0, 10) };
  const routeMin = since === undefined ? -Infinity : since - ROUTE_SLACK_MS;
  const routeMax = until === undefined ? Infinity : until + ROUTE_SLACK_MS;
  for (const f of files) {
    const id = f.replace(/\.jsonl$/, '');
    const m = meta.get(id);
    if (!m || m.role !== 'lead') continue;
    if (m.lane && m.lane === m.team) continue; // the Overlord is the sink, not a source.
    if (BUG_LANES.has(m.lane)) continue; // the bug lane is @bug: its own mentions are already in @bug.
    const overlordIds = overlordByTeam.get(m.team) || new Set();
    const mentions = [];
    let routed = false;
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type === 'tool') {
        if (e.ts >= routeMin && e.ts <= routeMax) {
          if (INBOX_ADD_RE.test(JSON.stringify(e)) || sendToOverlord(e, overlordIds)) routed = true;
        }
        continue;
      }
      if (e.type !== 'input' && e.type !== 'output') continue;
      if (since !== undefined && e.ts < since) continue;
      if (until !== undefined && e.ts > until) continue;
      if (e.type === 'output') {
        if (typeof e.text === 'string' && isOpsMention(e.text)) mentions.push({ ts: e.ts, text: e.text });
      } else {
        const t = handoffOpsText(e.text);
        if (t && isOpsMention(t)) mentions.push({ ts: e.ts, text: t });
      }
    }
    if (!mentions.length) continue;
    r.mentions += mentions.length;
    if (routed) { r.routed += mentions.length; continue; }
    const lane = m.lane || '(none)';
    r.byLane[lane] = (r.byLane[lane] || 0) + mentions.length;
    r.total += mentions.length;
    for (const mn of mentions) r.examples.push({ run: id, lane, ts: mn.ts, tail: mn.text.trim().slice(-160) });
  }
  r.examples.sort((a, b) => (a.lane === b.lane ? a.ts - b.ts : a.lane < b.lane ? -1 : 1));
  return r;
}

// ================= bucket 7: scriptable turns (idea-346) =================
// Turns (input -> next turn_done) whose shape repeats: same role + input kind + tool sequence, short output. Candidates a
// script/hook/schedule/cheap tier could replace, ranked by tokens. Report-only; never builds a replacement.
export const SCRIPTABLE_MIN_TURNS = 5;
export const SCRIPTABLE_MAX_MEDIAN_CHARS = 400;
export const SCRIPTABLE_TOP = 10;
export const SCRIPTABLE_HEAD_CHARS = 60;
const SHORT_LINE = /^\W*(yes|no|ok|done|pass|fail|still running|nothing new|no change|waiting)\b/i;
export const normalizeInputHead = (text) => String(text ?? '')
  .replace(/\brn-[0-9a-f]{6,}\b/gi, '').replace(/\brr-\d{8,14}-[0-9a-f]{3,6}\b/gi, '').replace(/\b[0-9a-f]{7,40}\b/gi, '')
  .replace(/\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?/g, '').replace(/(?:[A-Za-z]:)?[\\/][\w.\\/-]+/g, '')
  .replace(/\d+/g, '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, SCRIPTABLE_HEAD_CHARS);
export function toolVerb(e) {
  if (!/^(Bash|PowerShell)$/.test(e.name)) return e.name;
  let cmd = String(e.input?.command ?? '').trim().replace(/^(cd\s+\S+\s*(&&|;)\s*)+/, '');
  cmd = cmd.replace(/^(node\s+\S*vs\.mjs|vs)\b/, 'vs');
  const words = cmd.split(/\s+/).filter((w) => w && !w.startsWith('-')).slice(0, 2).map((w) => normalizeInputHead(w));
  return `${e.name}:${words.filter(Boolean).join(' ')}`;
}
export const SCRIPTABLE_REAL_OUTPUT_CHARS = 1000;
export const SCRIPTABLE_HINTS = [
  [/restart drain|restart-done|hold lifted/i, 'restart drain/ack: scripted by the restart flow (idea-347)'],
  [/soft limit|context check/i, 'none: soft-limit wrap-up prompt is a system injection, output is the handoff note'],
  [/\[vs watch\]|\bvs (watch|wait|verdict)\b|\b(sleep|start-sleep)\b|poll|waiting|still running/i, 'vs watch / vs wait / vs verdict (end the turn, one ping)'],
  [/schedule|cron|\bdaily\b|\bevery \w+ (min|hour|day)/i, 'server/schedules.mjs (timed action)'],
  [/successor|handoff|you are .{0,30}(lead|buddy|worker)|spawn/i, 'hooks (server/hooks/) at spawn/turn boundary'],
  [/vs inbox|\binbox\b|dedupe/i, 'server/inbox.mjs (inbox/handoff dedupe)'],
  [/vs log/i, 'auto-gen In Flight/Teams lines from vs log (brief)'],
  [/\b(git|gh|npm|node --test|pr view|pr checks)\b/i, 'pre-push / CI gate'],
  [/status|digest|summary|report|what'?s|pull/i, 'cheap-tier digest (Flash; P5 tiers, idea-77)'],
];
// The first two (restart, soft-limit) match on the input head only, so a tool call (`vs log restart-feedback`) can't trigger them.
export const scriptableHint = (sig, head) => (SCRIPTABLE_HINTS.find(([re], i) => re.test(i < 2 ? head : `${sig} ${head}`)) || [null, 'candidate: no seed match, read the examples'])[1];
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0; };

export function scriptableTurnsBucket(dir, { since, until } = {}) {
  const groups = new Map();
  let turns = 0;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl'))) {
    const run = f.replace(/\.jsonl$/, '');
    let meta = {}, cur = null, base = 0;
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type === 'created') { meta = e.meta || {}; continue; }
      if (e.type === 'input') { if (!cur) cur = { ts: e.ts, text: String(e.text ?? ''), tools: [], tokens: 0, out: 0, shortOut: false }; continue; }
      if (e.type === 'turn_done') {
        const cost = Number(e.costUsd), has = Number.isFinite(cost);
        const delta = has ? costDelta(cost, base) : 0;
        if (has) base = cost;
        const t = cur; cur = null;
        if (!t || (since !== undefined && t.ts < since) || (until !== undefined && t.ts > until)) continue;
        turns++;
        const head = normalizeInputHead(t.text), tools = [];
        for (const v of t.tools) if (tools[tools.length - 1] !== v) tools.push(v);
        const sig = `${meta.role || '(none)'} | ${head} | ${tools.join(' > ') || '(no tools)'}`;
        let g = groups.get(sig);
        if (!g) groups.set(sig, (g = { signature: sig, head, turns: [] }));
        g.turns.push({ run, ts: t.ts, tokens: t.tokens, cost: delta, outChars: t.out, short: t.shortOut, role: meta.role || '(none)', lane: meta.lane || '(none)' });
        continue;
      }
      if (!cur) continue;
      if (e.type === 'usage' && e.windowOnly !== true) cur.tokens += (Number(e.inputTokens) || 0) + (Number(e.outputTokens) || 0);
      else if (e.type === 'tool' && e.phase === 'call') cur.tools.push(toolVerb(e));
      else if (e.type === 'output' && typeof e.text === 'string') { cur.out += e.text.length; if (SHORT_LINE.test(e.text.trim())) cur.shortOut = true; }
    }
  }
  const clusters = [];
  for (const g of groups.values()) {
    const t = g.turns, runs = new Set(t.map((x) => x.run)), days = new Set(t.map((x) => new Date(x.ts).toISOString().slice(0, 10)));
    if (t.length < SCRIPTABLE_MIN_TURNS || (runs.size < 2 && days.size < 2)) continue;
    const med = median(t.map((x) => x.outChars));
    const notScriptable = med >= SCRIPTABLE_REAL_OUTPUT_CHARS; // fixed-shape input, real output (handoff notes): shown, never a finding
    if (!(notScriptable || med < SCRIPTABLE_MAX_MEDIAN_CHARS || t.filter((x) => x.short).length / t.length >= 0.5)) continue;
    const tokens = t.reduce((a, x) => a + x.tokens, 0), cost = Math.round(t.reduce((a, x) => a + x.cost, 0) * 1e6) / 1e6;
    const by = (k) => Object.entries(t.reduce((m, x) => ((m[x[k]] = (m[x[k]] || 0) + 1), m), {})).sort((a, b) => b[1] - a[1]).map(([v]) => v);
    clusters.push({
      signature: g.signature, notScriptable, n: t.length, runs: runs.size, days: days.size, tokens, costUsd: cost, medianOutChars: med,
      roles: by('role'), lanes: by('lane'), hint: scriptableHint(g.signature, g.head), examples: t.slice(0, 2).map((x) => ({ run: x.run, ts: x.ts })),
    });
  }
  clusters.sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens);
  return { turns, clusters: clusters.slice(0, SCRIPTABLE_TOP), clusterCount: clusters.length };
}

export function printScriptable(sc) {
  console.log(`(7) scriptable turns: ${sc.turns} turns scanned, ${sc.clusterCount} fixed-shape clusters (top ${sc.clusters.length}, ranked by total $)`);
  console.log('    $ (ranked) | tokens | n | roles | shape | hint');
  for (const c of sc.clusters) console.log(`    $${c.costUsd.toFixed(2)} | ${c.tokens} | ${c.n} (${c.runs} runs/${c.days} d) | ${c.roles.join(',')} | ${c.signature} | ${c.notScriptable ? `not-scriptable (real output, median ${c.medianOutChars} chars)` : c.hint}`);
}

function printWaste({ buckets, ownerInputs, stampsByLane, waste: { relay, handoffs, fixers, fixOffers, unroutedOps } }) {
  console.log('\n== waste report ==');
  console.log(`(1) rubber stamps: ${buckets['rubber stamp'] || 0} of ${ownerInputs} owner inputs`);
  console.log('    by lane:', JSON.stringify(stampsByLane));
  console.log(`(2) owner-as-relay: strict (owner:true, report-shaped, VS notices/forwards excluded) = ${relay.strict}`);
  console.log(`    unmarked report-shaped (upper bound, may be agent sends) = ${relay.unmarkedUpperBound}; system/forwarded excluded = ${relay.systemOrForwardedExcluded}`);
  const h = handoffs.handoffs;
  console.log(`(3) lead runs ${handoffs.leadRuns} (${handoffs.fixtureRuns} are handoff-test fixtures, excluded). Real handoffs ${h.total}: <100k ${h.under100k}, >=100k ${h.atOrOver100k}, predecessor unknown ${h.predecessorUnknown}`);
  console.log('    by trigger:', JSON.stringify(handoffs.byTrigger));
  console.log('    fixture runs by lane:', JSON.stringify(handoffs.fixtureByLane));
  for (const [lane, c] of Object.entries(handoffs.churn)) console.log(`    churn ${lane}: runs ${c.runs} (handoff successors ${c.handoffSuccessors}, fresh ${c.freshSpawns}, thin <5 outputs ${c.thinRuns}, under100k ${c.under100k})`);
  console.log(`(4) fixers: ${fixers.unitsSeen} units seen; 2+ implementers ${fixers.multiWorker.length}; across lanes ${fixers.laneBounce.length}; fix unit <24h after merge ${fixers.fixAfterMerge.length}`);
  console.log(`    First-parent merges: ${fixers.mergeAttribution.attributed} attributed, ${fixers.mergeAttribution.unattributed} unattributed (mainline back-merges excluded)`);
  for (const c of FIXER_CLASSES) console.log(`    class ${c}: ${fixers.classes[c].length} units (${fixers.successorClasses[c]} extra implementers) ${JSON.stringify(fixers.classes[c].slice(0, 8))}`);
  console.log('    multi-worker:', JSON.stringify(fixers.multiWorker.slice(0, 15)));
  console.log('    lane bounce:', JSON.stringify(fixers.laneBounce.slice(0, 10)));
  console.log('    fix after merge:', JSON.stringify(fixers.fixAfterMerge.slice(0, 10)));
  console.log(`(5) fix offered as a question (incl. ${fixOffers.leanAsks} lean-asks): ${fixOffers.total} of ${fixOffers.outputs} agent outputs`);
  console.log(`    raw ${fixOffers.raw}, ${fixOffers.collapsed} repeats collapsed (same lane+agent+question+UTC day)${fixOffers.topRepeater ? `; top repeater ${fixOffers.topRepeater.agent} x${fixOffers.topRepeater.repeats} repeats (raw ${fixOffers.topRepeater.raw})` : ''}`);
  const pd = fixOffers.perDay, low = new Set(lowDays(pd)), part = new Set(partialEdgeDays(pd));
  console.log(`    agent outputs per UTC day: ${Object.keys(pd).filter(isDayKey).sort().map((d) => `${d.slice(5)}=${pd[d]}${part.has(d) ? ' (partial)' : ''}${low.has(d) ? ' LOW (idle or logging gap)' : ''}`).join(' ')}${pd.unknown ? ` undated ${pd.unknown}` : ''}`);
  console.log('    by lane:', JSON.stringify(fixOffers.byLane));
  console.log('    by role:', JSON.stringify(fixOffers.byRole));
  for (const x of fixOffers.examples.slice(0, 3)) console.log(`    e.g. ${x.run} ${x.lane}/${x.role}: ...${x.tail.slice(-120).replace(/\n/g, ' ')}`);
  console.log(`(6) unrouted ops (audit-key: ${unroutedOps.auditKey}): ${unroutedOps.total} unrouted of ${unroutedOps.mentions} mentions (${unroutedOps.routed} routed)`);
  console.log('    by lane:', JSON.stringify(unroutedOps.byLane));
  for (const x of unroutedOps.examples.slice(0, 3)) console.log(`    e.g. ${x.run} ${x.lane}: ...${x.tail.slice(-100).replace(/\n/g, ' ')}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const r = audit(args);
  if (args.waste) {
    const runs = loadRuns(args.dir);
    r.waste = { relay: relayBucket(runs, args), handoffs: handoffBucket(runs, args), fixers: fixerBucket(runs, gitMerges(args.repo)), fixOffers: fixOfferBucket(args.dir, args), unroutedOps: unroutedOpsBucket(args.dir, args), scriptable: scriptableTurnsBucket(args.dir, args) };
  }
  if (args.json) console.log(JSON.stringify(r, null, 2));
  else {
    console.log(`transcripts scanned:        ${r.transcripts}`);
    console.log(`owner inputs:               ${r.ownerInputs}`);
    console.log(`short inputs (<=${MAX_SHORT_WORDS} words):   ${r.shortInputs}`);
    console.log(`  to brainstorm agents:     ${r.shortToBrainstorm}`);
    console.log('buckets (short inputs):');
    for (const [b] of [...BUCKET_PATTERNS, ['other']]) {
      console.log(`  ${b}: ${r.buckets[b] || 0}`);
      for (const [p, n] of r.topPhrases[b] || []) console.log(`      ${n}x ${p}`);
    }
    if (r.waste) { printWaste(r); printScriptable(r.waste.scriptable); }
  }
}
