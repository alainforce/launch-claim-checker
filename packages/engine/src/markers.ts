// Delimiters for untrusted text in prompts (the draft, the claim, Jira/Confluence evidence).
// Picks a marker name that occurs in none of the given texts, so content can't close its own
// block early. Deterministic: same texts -> same marker (recordings are keyed on the prompt).

export function safeMarker(base: string, texts: string[]): string {
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (texts.every((t) => !t.includes(`<${name}>`) && !t.includes(`</${name}>`))) return name;
  }
}

export function wrap(marker: string, content: string): string {
  return `<${marker}>\n${content}\n</${marker}>`;
}
