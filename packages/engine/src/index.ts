// Public API of @lans/engine. Apps import from '@lans/engine' only, never from deep paths.

export type { Llm, LlmMessage, LlmOptions, LlmRole } from './llm';
export { truncationError } from './llm';
export * from './types';
export type * from './inputs';

export { extractClaims, buildExtractMessages, parseExtractResponse, mergeSections, EXTRACT_MAX_TOKENS, MAX_PAGE_CHARS, EXTRACT_CONCURRENCY, SECTION_ATTEMPTS } from './extractClaims';
export type { ExtractContext, ExtractOptions } from './extractClaims';
export { splitSections, SECTION_MAX_CHARS, MAX_SECTIONS } from './sections';
export type { PageSection } from './sections';
export { gatherEvidence, MAX_DESCRIPTION_CHARS, MAX_PAGE_BODY_CHARS } from './gatherEvidence';
export type { Delivery, EvidenceItem, EvidenceSet, IssueEvidence, PageEvidence, ReleaseChange, VersionEvidence } from './gatherEvidence';
export { formatEvidence, formatEvidenceItem, quotableText, SHORTENED_MARKER } from './formatEvidence';
export { selectForFirstPass, selectForVerification, DEFAULT_SELECTION, estimateTokens } from './selectEvidence';
export type { EvidenceSelection, SelectionOptions } from './selectEvidence';
export { judgeClaim, judgeFirstPass, judgeSecondCheck, buildJudgeMessages, locateExcerpt, JUDGE_MAX_TOKENS } from './judgeClaim';
export type { PendingContradiction, FirstPassOutcome } from './judgeClaim';
export { splitSentences, groupClaimsBySentence, sentenceVerdict } from './sentences';
export type { SentenceSpan, SentenceVerdict } from './sentences';
export { PROMPT_VERSION } from './version';
export { normalizeForMatch } from './textMatch';
