// Forge implementation of the engine's Llm interface. Lives outside the engine package
// (@lans/engine) on purpose: this is the only engine-path file that imports @forge/llm. The caller
// passes the model, taken from ./models.ts (EXTRACT_MODEL / JUDGE_MODEL / LLM_MODEL).

import { chat } from '@forge/llm';
import { truncationError, type Llm } from '@lans/engine';

export interface LlmUsage {
  model: string;
  purpose?: string;
  inputTokens: number;
  outputTokens: number;
  finishReason?: string;
}

// @forge/llm types finish_reason as a plain string and the docs don't list its values.
// These are the usual "hit the output limit" values; every finish_reason is logged so we can
// confirm the real ones. The engine ALSO detects unterminated JSON, as a second line of defence.
const TRUNCATION_REASONS = new Set(['length', 'max_tokens', 'max_completion_tokens']);

export interface ForgeLlmOptions {
  /** Model id from src/config.ts. */
  model: string;
  /** Lets callers (e.g. the eval app) total tokens per run. Usage is also logged. */
  onUsage?: (usage: LlmUsage) => void;
}

export function createForgeLlm({ model, onUsage }: ForgeLlmOptions): Llm {
  return async (messages, options) => {
    const response = await chat({
      model,
      messages,
      max_completion_tokens: options?.maxTokens,
    });

    const choice = response.choices[0];
    const usage: LlmUsage = {
      model,
      purpose: options?.purpose,
      inputTokens: response.usage?.input_tokens ?? 0,
      outputTokens: response.usage?.output_tokens ?? 0,
      finishReason: choice?.finish_reason,
    };
    console.log(
      `llm ${usage.purpose ?? '-'} model=${usage.model} in=${usage.inputTokens} out=${usage.outputTokens} finish=${usage.finishReason ?? '?'}`,
    );
    onUsage?.(usage);

    const content = choice?.message.content ?? '';
    const text = typeof content === 'string' ? content : content.map((part) => part.text).join('');

    if (isTruncation(usage.finishReason)) {
      throw truncationError(usage.finishReason, options?.maxTokens, text);
    }
    return text;
  };
}

export function isTruncation(finishReason: string | undefined): boolean {
  return !!finishReason && TRUNCATION_REASONS.has(finishReason.toLowerCase());
}
