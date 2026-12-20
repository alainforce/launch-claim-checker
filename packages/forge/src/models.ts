// Model configuration shared by mylans and lans-eval. Every @forge/llm call must take its model
// from here (the model is part of the recording key, so both apps must agree).
//
// LLM_MODEL choice (checked 2026-11-17 against the Forge LLMs models page):
// - Judging runs Jan 5 - Feb 3, 2027; we require availability until at least Feb 28, 2027.
// - Haiku 4.5 ("not sooner than" Oct 15, 2026) and Sonnet 4.5 (Sep 29, 2026) are already past
//   their tentative retirement dates; Sonnet 4.6 (Feb 17, 2027) and Opus 4.6 (Feb 5, 2027) fall
//   before Feb 28, 2027.
// - Cheapest remaining tier is Sonnet: claude-sonnet-5 ("not sooner than" Jun 30, 2027).
// - Retirement dates are tentative; re-check before the Dec 18 code freeze.
// - claude-sonnet-5 does NOT accept `temperature` or `top_p`: never send them.
export const LLM_MODEL = 'claude-sonnet-5';

/** Model for claim extraction (engine step 1). */
export const EXTRACT_MODEL: string = LLM_MODEL;

/** Model for judging claims, including the second check of Contradicted verdicts (engine step 3). */
export const JUDGE_MODEL: string = LLM_MODEL;
