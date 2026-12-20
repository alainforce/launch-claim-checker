// Product markup -> the plain text the engine reads.
// - Jira descriptions arrive as ADF (Atlassian Document Format, JSON).
// - Confluence pages arrive as storage format (XHTML with ac:/ri: elements).
// Blocks are separated by a blank line, line breaks inside a block by "\n", headings get "#" marks
// (the same shape as the fixtures, which the extraction prompt was tuned on).
// People are never carried into the text: a user mention (ADF "mention", storage <ri:user>) becomes
// the neutral "@user", so no display name or account id reaches a snapshot or a prompt.

/** What a user mention turns into. */
export const MENTION_TEXT = '@user';

// --- ADF ---------------------------------------------------------------------------------------------

interface AdfNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
}

const BLOCK_JOIN = '\n\n';

export function adfToText(doc: unknown): string {
  if (!doc || typeof doc !== 'object') return typeof doc === 'string' ? doc : '';
  return blocksOf(doc as AdfNode).join(BLOCK_JOIN).trim();
}

function blocksOf(node: AdfNode): string[] {
  switch (node.type) {
    case 'doc':
    case 'layoutSection':
    case 'layoutColumn':
    case 'expand':
    case 'nestedExpand':
    case 'panel':
      return (node.content ?? []).flatMap(blocksOf);
    case 'paragraph':
      return nonEmpty(inline(node));
    case 'heading':
      return nonEmpty(inline(node), `${'#'.repeat(Number(node.attrs?.level ?? 1))} `);
    case 'bulletList':
      return (node.content ?? []).map((li) => `- ${listItemText(li)}`).filter((s) => s.trim() !== '-');
    case 'orderedList':
      return (node.content ?? []).map((li, i) => `${i + 1}. ${listItemText(li)}`);
    case 'blockquote':
      return (node.content ?? []).flatMap(blocksOf).map((b) => `> ${b}`);
    case 'codeBlock':
      return nonEmpty(inline(node));
    case 'rule':
      return ['---'];
    case 'table':
      return (node.content ?? []).map((row) => (row.content ?? []).map((cell) => (cell.content ?? []).flatMap(blocksOf).join(' ')).join(' | '));
    default:
      return node.content ? (node.content ?? []).flatMap(blocksOf) : nonEmpty(inline(node));
  }
}

function listItemText(li: AdfNode): string {
  return (li.content ?? []).flatMap(blocksOf).join(' ');
}

function nonEmpty(text: string, prefix = ''): string[] {
  return text.trim() ? [prefix + text.trim()] : [];
}

function inline(node: AdfNode): string {
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  if (node.type === 'mention') return MENTION_TEXT;
  if (node.type === 'emoji' || node.type === 'status') return String(node.attrs?.text ?? node.attrs?.shortName ?? '');
  if (node.type === 'inlineCard' || node.type === 'blockCard') return String(node.attrs?.url ?? '');
  if (node.type === 'date' && node.attrs?.timestamp) return new Date(Number(node.attrs.timestamp)).toISOString().slice(0, 10);
  return (node.content ?? []).map(inline).join('');
}

// --- Confluence storage format -----------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? whole;
  });
}

const BLOCK_TAGS = 'p|div|li|tr|blockquote|pre|h[1-6]|table|ul|ol|ac:layout-section|ac:layout-cell|ac:task';

export function storageToText(storage: string): string {
  let s = storage.replace(/\r\n/g, '\n');
  // Jira issue macros: keep the issue key (pages that "link" issues this way).
  s = s.replace(/<ac:structured-macro\b[^>]*ac:name="jira"[^>]*>([\s\S]*?)<\/ac:structured-macro>/g, (_, inner: string) => {
    const key = /<ac:parameter\b[^>]*ac:name="key"[^>]*>([^<]*)<\/ac:parameter>/.exec(inner);
    return key ? key[1].trim() : '';
  });
  // Code / plain-text bodies: keep the CDATA content.
  s = s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, text: string) => text.replace(/</g, '&lt;'));
  // Links to pages: keep the link text, else the page title. User mentions: "@user", even with a link body.
  s = s.replace(/<ac:link\b[^>]*>([\s\S]*?)<\/ac:link>/g, (_, inner: string) => {
    if (/<ri:user\b/.test(inner)) return MENTION_TEXT;
    const body = /<ac:(?:plain-text-)?link-body>([\s\S]*?)<\/ac:(?:plain-text-)?link-body>/.exec(inner);
    if (body) return body[1];
    const page = /<ri:page\b[^>]*ri:content-title="([^"]*)"/.exec(inner);
    return page ? page[1] : '';
  });
  s = s.replace(/<h([1-6])\b[^>]*>/g, (_, level: string) => `\u0000${'#'.repeat(Number(level))} `);
  s = s.replace(/<li\b[^>]*>/g, '\u0000\u0001'); // bullet marker: applied to the item's first text block
  s = s.replace(/<br\s*\/?>/g, '\n');
  s = s.replace(/<\/?(?:td|th)\b[^>]*>/g, ' ');
  s = s.replace(new RegExp(`</?(?:${BLOCK_TAGS})\\b[^>]*>`, 'g'), '\u0000');
  s = s.replace(/<[^>]+>/g, ''); // any other tag (spans, emphasis, ac:/ri: elements): keep its text
  s = decodeEntities(s);
  const out: string[] = [];
  let bullet = false; // an <li> opened and its text hasn't come yet (e.g. <li><p>text</p></li>)
  for (const raw of s.split('\u0000')) {
    if (raw.startsWith('\u0001')) bullet = true;
    const block = raw
      .replace(/\u0001/g, '')
      .split('\n')
      .map((line) => line.replace(/[ \t ]+/g, ' ').trim())
      .join('\n')
      .trim();
    if (!block || /^#+$/.test(block)) continue;
    out.push(bullet ? `- ${block}` : block);
    bullet = false;
  }
  return out.join(BLOCK_JOIN);
}
