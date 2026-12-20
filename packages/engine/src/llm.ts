// The engine's only view of a language model.
// Implementations live OUTSIDE src/engine (Forge adapter, recorder, replayer), so the engine
// stays pure and testable without Forge. The model name is chosen by the implementation
// (from @lans/forge models.ts), never by engine code.

import { EngineError } from './types';

export type LlmRole = 'system' | 'user' | 'assistant';

export interface LlmMessage {
  role: LlmRole;
  content: string;
}

export interface LlmOptions {
  /** Upper bound on output tokens (cost control). */
  maxTokens?: number;
  /** Short label for logs, e.g. "extract-claims". Not sent to the model, not part of any cache key. */
  purpose?: string;
}

export type Llm = (messages: LlmMessage[], options?: LlmOptions) => Promise<string>;

/**
 * The error every Llm implementation throws when the model hit the output limit. Built in one
 * place so a replayed truncation (recorder/replayer) is identical to the live one (Forge adapter).
 */
export function truncationError(finishReason: string | undefined, maxTokens: number | undefined, raw: string): EngineError {
  return new EngineError(
    `LLM reply was truncated (finish_reason=${finishReason ?? '?'}, maxTokens=${maxTokens ?? 'default'})`,
    'truncated',
    raw,
  );
}
