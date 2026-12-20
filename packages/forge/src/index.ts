// Public API of @lans/forge: Forge-specific code shared by the product app (mylans) and the
// dev-only eval app (lans-eval). Both must call the model the same way, or recordings made by
// lans-eval would not match what the product does.

export { createForgeLlm, isTruncation } from './forgeLlm';
export type { ForgeLlmOptions, LlmUsage } from './forgeLlm';
export { LLM_MODEL, EXTRACT_MODEL, JUDGE_MODEL } from './models';
