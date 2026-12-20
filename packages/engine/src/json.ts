import { EngineError } from './types';

/**
 * Parse the first JSON object in an LLM reply (tolerates ```json fences and text around it).
 * Scans brackets (string-aware) to find where the object ends, so a reply that stops mid-object
 * is reported as truncated rather than as generic bad JSON.
 */
export function parseJsonObject(raw: string): unknown {
  const start = raw.indexOf('{');
  if (start === -1) {
    throw new EngineError('LLM reply contains no JSON object', 'invalid-json', raw);
  }

  const stack: string[] = []; // expected closers
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') {
      // A closer that doesn't match is broken JSON, not a cut-off reply.
      if (stack.pop() !== ch) {
        throw new EngineError(`LLM reply is not valid JSON: unexpected "${ch}" at position ${i}`, 'invalid-json', raw);
      }
      if (stack.length === 0) {
        end = i;
        break;
      }
    }
  }

  if (end === -1) {
    throw new EngineError(
      'LLM reply was truncated: the JSON object never closes (the model probably hit maxTokens)',
      'truncated',
      raw,
    );
  }
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch (e) {
    throw new EngineError(`LLM reply is not valid JSON: ${(e as Error).message}`, 'invalid-json', raw);
  }
}
