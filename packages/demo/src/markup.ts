// Plain fixture text -> the markup the products store.
// - Jira descriptions: Atlassian Document Format (ADF), one paragraph per blank-line-separated block,
//   single newlines as hard breaks.
// - Confluence pages: storage format (XHTML). "# ", "## ", "### " lines become headings, other blocks
//   paragraphs.
// The fixtures use only these constructs. Anything else that looks like markup (lists, tables, code,
// emphasis) fails loudly instead of being stored as literal characters.

export class MarkupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MarkupError';
  }
}

export interface AdfText {
  type: 'text';
  text: string;
}
export interface AdfHardBreak {
  type: 'hardBreak';
}
export interface AdfParagraph {
  type: 'paragraph';
  content: (AdfText | AdfHardBreak)[];
}
export interface AdfDoc {
  type: 'doc';
  version: 1;
  content: AdfParagraph[];
}

const UNSUPPORTED: { what: string; re: RegExp }[] = [
  { what: 'list item', re: /^\s*(?:[-*+]|\d+[.)])\s/m },
  { what: 'table', re: /^\s*\|/m },
  { what: 'code', re: /`/ },
  { what: 'emphasis', re: /\*\*|__|(?:^|\s)\*\S|(?:^|\s)_\S/ },
  { what: 'link', re: /\]\(/ },
  { what: 'quote', re: /^\s*>/m },
];

function checkSupported(text: string, where: string, allowHeadings: boolean): void {
  for (const { what, re } of UNSUPPORTED) {
    const m = re.exec(text);
    if (m) throw new MarkupError(`${where}: unsupported markup (${what}) near "${text.slice(Math.max(0, m.index - 20), m.index + 20)}"`);
  }
  if (!allowHeadings && /^\s*#/m.test(text)) throw new MarkupError(`${where}: headings are not supported here`);
}

function blocks(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter((b) => b.length > 0);
}

/** Plain text -> ADF document. Returns null for empty text (no description). */
export function textToAdf(text: string | null | undefined, where = 'text'): AdfDoc | null {
  if (!text || !text.trim()) return null;
  checkSupported(text, where, false);
  return {
    type: 'doc',
    version: 1,
    content: blocks(text).map((block) => {
      const content: (AdfText | AdfHardBreak)[] = [];
      block.split('\n').forEach((line, i) => {
        if (i > 0) content.push({ type: 'hardBreak' });
        if (line) content.push({ type: 'text', text: line });
      });
      return { type: 'paragraph', content };
    }),
  };
}

const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Plain text with "#"-style headings -> Confluence storage format. */
export function textToStorage(text: string, where = 'text'): string {
  checkSupported(text, where, true);
  return blocks(text)
    .map((block) => {
      const heading = /^(#{1,3}) (.+)$/.exec(block);
      if (heading) {
        if (block.includes('\n')) throw new MarkupError(`${where}: a heading must be a single line: "${block.slice(0, 40)}"`);
        const level = heading[1].length;
        return `<h${level}>${escapeXml(heading[2].trim())}</h${level}>`;
      }
      if (block.startsWith('#')) throw new MarkupError(`${where}: unsupported heading "${block.slice(0, 40)}"`);
      return `<p>${block.split('\n').map(escapeXml).join('<br />')}</p>`;
    })
    .join('');
}
