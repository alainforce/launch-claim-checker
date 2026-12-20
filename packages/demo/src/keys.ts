// Issue key mapping for the demo loader.
// A new Jira project numbers its issues from 1, so the fixture keys (WL-101..WL-143) become other keys
// on the live site. Text that mentions a key is rewritten in ONE pass over whole keys only
// (WL-12 can never match inside WL-120), and any key that is not in the mapping fails loudly.

export class KeyMappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyMappingError';
  }
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every whole issue key of `projectKey` in `text`, in order (duplicates kept). */
export function findKeys(text: string, projectKey: string): string[] {
  return [...text.matchAll(keyRegex(projectKey))].map((m) => m[0]);
}

function keyRegex(projectKey: string): RegExp {
  return new RegExp(`\\b${escape(projectKey)}-\\d+\\b`, 'g');
}

/**
 * Replace every whole key of `projectKey` using `map` (fixture key -> live key).
 * Throws on a key missing from the map, and on key-like text that isn't a whole key
 * (e.g. "WL-120a" or "WL-07x"), which would otherwise slip through unchanged.
 */
export function rewriteKeys(text: string, projectKey: string, map: Readonly<Record<string, string>>, where = 'text'): string {
  // Digits followed directly by a letter or underscore (no digit in the class, or "WL-120" would
  // backtrack to "WL-12" + "0" and match).
  const malformed = new RegExp(`\\b${escape(projectKey)}-\\d+[A-Za-z_]`, 'g');
  const bad = malformed.exec(text);
  if (bad) throw new KeyMappingError(`${where}: key-like text that is not a whole issue key: "${bad[0]}…"`);

  return text.replace(keyRegex(projectKey), (key) => {
    const live = map[key];
    if (!live) throw new KeyMappingError(`${where}: issue key ${key} is not in the key mapping`);
    return live;
  });
}
