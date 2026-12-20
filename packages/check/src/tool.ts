// What the Rovo agent (and, in step 4, MCP clients) get back from "get claim check results": a compact,
// self-explanatory JSON built ONLY from final verdicts. Pure, so it is tested without Forge.
//
// Safety rules (decision 3, precision over recall):
// - a claim waiting for its second check ("verifying") is only counted as still checking: its first-pass
//   reason and excerpt are NOT returned, so an unconfirmed Contradicted can never reach the chat;
// - every field is picked explicitly from the view; nothing else of a stored result (e.g. the model's
//   hidden "analysis", which the engine never stores anyway) can pass through;
// - page ids in reasons become page titles, and evidence links are absolute (the site's base URL).

import { reasonText } from './reason';
import type { CheckView, ClaimView, ExcerptView, SentenceView } from './view';

export interface EvidenceRef {
  label: string;
  href?: string;
}

export interface ToolSource {
  title: string;
  url?: string;
}

export interface ToolClaim {
  claim: string;
  verdict: 'Contradicted' | 'Unverified' | 'Supported' | "Couldn't check";
  reason?: string;
  /** Contradicted: where the first pass found the conflict (word for word in that source). */
  foundIn?: { source: ToolSource; quote: string };
  /** Contradicted: the independent second check's own quote, when it differs from foundIn. */
  confirmedBy?: { source: ToolSource; quote: string };
  /** Contradicted: how the independent second check agreed (with the same quote, or with another one). */
  secondCheck?: 'confirmed with the same quote' | 'confirmed with another quote';
  /** Unverified: what was looked at. */
  lookedAt?: ToolSource[];
}

export interface ToolSentence {
  sentence: string;
  claims: ToolClaim[];
  /** Claims of this sentence not finished yet (their details are never shown early). */
  stillChecking?: number;
}

export interface ToolResult {
  status: 'done' | 'checking' | 'error';
  page: string;
  project: string;
  release: string;
  /** The page version that was checked, and whether the page has been edited since. */
  checkedPageVersion: number;
  pageChangedSinceCheck: boolean;
  checkedAt: string;
  /** One line, ready to show. */
  summary: string;
  progress: { claimsChecked: number; claimsTotal: number };
  mistakes: ToolSentence[];
  unverified: ToolSentence[];
  couldNotCheck: ToolSentence[];
  counts: { sentences: number; mistakes: number; unverified: number; ok: number; opinions: number; noCheckableClaim: number; couldNotCheck: number; stillChecking: number };
  notes: string[];
  error?: string;
}

/** Display only: long excerpts are cut (the full excerpt is what code verified and stored). */
export const TOOL_QUOTE_MAX_CHARS = 400;

const cut = (s: string, max = TOOL_QUOTE_MAX_CHARS) => (s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`);

function absolute(href: string | undefined, siteUrl: string | undefined): string | undefined {
  if (!href) return undefined;
  if (/^https?:\/\//.test(href)) return href;
  return siteUrl ? `${siteUrl.replace(/\/+$/, '')}${href.startsWith('/') ? '' : '/'}${href}` : href;
}

function source(id: string, evidence: Record<string, EvidenceRef>, siteUrl?: string): ToolSource {
  const e = evidence[id];
  const url = absolute(e?.href, siteUrl);
  return { title: e?.label ?? id, ...(url ? { url } : {}) };
}

const isFinal = (c: ClaimView) => c.verdict !== 'pending' && c.verdict !== 'verifying';

function toolClaim(c: ClaimView, evidence: Record<string, EvidenceRef>, siteUrl?: string): ToolClaim | null {
  const excerpt = (x: ExcerptView) => ({ source: source(x.evidenceId, evidence, siteUrl), quote: cut(x.text) });
  const reason = c.reason ? reasonText(c.reason, evidence) : undefined;
  switch (c.verdict) {
    case 'Contradicted':
      return {
        claim: c.text,
        verdict: 'Contradicted',
        ...(reason ? { reason } : {}),
        ...(c.found ? { foundIn: excerpt(c.found) } : {}),
        ...(c.confirmed ? { confirmedBy: excerpt(c.confirmed) } : {}),
        secondCheck: c.confirmedSame ? 'confirmed with the same quote' : 'confirmed with another quote',
      };
    case 'Unverified':
      return { claim: c.text, verdict: 'Unverified', ...(reason ? { reason } : {}), ...(c.citations.length ? { lookedAt: c.citations.map((id) => source(id, evidence, siteUrl)) } : {}) };
    case 'Supported':
      return { claim: c.text, verdict: 'Supported' };
    case 'Error':
      return { claim: c.text, verdict: "Couldn't check", ...(reason ? { reason } : {}) };
    default:
      return null; // Skipped opinions, and anything not final
  }
}

function toolSentence(s: SentenceView, evidence: Record<string, EvidenceRef>, siteUrl?: string): ToolSentence {
  const claims = s.claims.filter(isFinal).map((c) => toolClaim(c, evidence, siteUrl)).filter((c): c is ToolClaim => c !== null);
  const stillChecking = s.claims.filter((c) => !isFinal(c)).length;
  return { sentence: s.text, claims, ...(stillChecking ? { stillChecking } : {}) };
}

export interface ToolResultInput {
  view: CheckView;
  evidence: Record<string, EvidenceRef>;
  pageTitle: string;
  /** The page's current version (to say whether it changed since the check), when known. */
  currentPageVersion?: number;
  /** e.g. https://example.atlassian.net, to make evidence links absolute. */
  siteUrl?: string;
}

export function toolResult({ view, evidence, pageTitle, currentPageVersion, siteUrl }: ToolResultInput): ToolResult {
  const status: ToolResult['status'] = view.status === 'done' ? 'done' : view.status === 'error' ? 'error' : 'checking';
  const by = (v: SentenceView['verdict']) => view.sentences.filter((s) => s.verdict === v).map((s) => toolSentence(s, evidence, siteUrl));
  const k = view.counts;
  const counts = { sentences: view.sentences.length, mistakes: k.mistakes, unverified: k.unverified, ok: k.ok, opinions: k.opinions, noCheckableClaim: k.noClaims, couldNotCheck: k.errors, stillChecking: k.pending };
  const pageChangedSinceCheck = currentPageVersion !== undefined && currentPageVersion > view.pageVersion;

  let summary: string;
  if (status === 'error') summary = `The check could not be completed: ${view.error ?? 'unknown error'}`;
  else if (status === 'checking') {
    summary =
      view.progress.total === 0
        ? 'Checking: finding the claims on the page.'
        : `Checking: ${view.progress.done} of ${view.progress.total} claims done; ${plural(k.mistakes, 'sentence')} with a confirmed mistake so far.`;
  } else {
    const parts = [`${plural(k.mistakes, 'sentence')} with mistakes`, `${k.unverified} unverified`, `${k.ok} OK`];
    if (k.opinions) parts.push(`${plural(k.opinions, 'opinion')} (not checked)`);
    if (k.noClaims) parts.push(`${k.noClaims} with no checkable claim`);
    if (k.errors) parts.push(`${k.errors} could not be checked`);
    summary = `${plural(counts.sentences, 'sentence')} checked against release ${view.release}: ${parts.join(', ')}.`;
  }
  if (pageChangedSinceCheck) summary += ' The page has been edited since this check.';

  return {
    status,
    page: pageTitle,
    project: view.projectKey,
    release: view.release,
    checkedPageVersion: view.pageVersion,
    pageChangedSinceCheck,
    checkedAt: view.createdAt,
    summary,
    progress: { claimsChecked: view.progress.done, claimsTotal: view.progress.total },
    mistakes: by('has-mistake'),
    unverified: by('unverified'),
    couldNotCheck: by('error'),
    counts,
    notes: view.notes,
    ...(status === 'error' && view.error ? { error: view.error } : {}),
  };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

// --- Which page an action works on --------------------------------------------------------------------

/** The Atlassian app context Rovo adds to an action's payload (deterministic, not chosen by the model). */
export interface ActionProductContext {
  confluence?: { resourceType?: string; contentId?: string | number; url?: string };
  jira?: unknown;
  cloudId?: string;
  moduleKey?: string;
}

export type PageChoice = { pageId: string; from: 'context' | 'input'; siteUrl?: string } | { missing: string };

/** Wrappers a model may put around a link or id: code marks, quotes, brackets, emphasis. */
const WRAPPERS: [string, string][] = [['```', '```'], ['``', '``'], ['`', '`'], ['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['<', '>'], ['(', ')'], ['[', ']'], ['**', '**'], ['*', '*'], ['_', '_']];

/**
 * The model's page input without formatting around it: Markdown links "[title](url)", code marks (also a
 * stray "```" on one side only, as seen in a Rovo confirmation card), quotes, angle brackets, emphasis,
 * and a trailing full stop. Only the ends are touched; what is left must still be an id or a page link.
 */
export function cleanPageInput(input: unknown): string {
  let s = typeof input === 'string' || typeof input === 'number' ? String(input).trim() : '';
  const md = /^\[[^\]]*\]\(([^)\s]+)\)$/.exec(s);
  if (md) s = md[1];
  for (let changed = true; changed && s; ) {
    changed = false;
    for (const [open, close] of WRAPPERS) {
      if (s.length >= open.length + close.length && s.startsWith(open) && s.endsWith(close)) {
        s = s.slice(open.length, s.length - close.length).trim();
        changed = true;
      }
    }
    // A code fence or quote on one side only (e.g. "```https://...").
    const stripped = s.replace(/^(?:`+|["'“‘<])\s*/, '').replace(/\s*(?:`+|["'”’>])$/, '').replace(/[.,;]$/, '').trim();
    if (stripped !== s) {
      s = stripped;
      changed = true;
    }
    const inner = /^\[[^\]]*\]\(([^)\s]+)\)$/.exec(s);
    if (inner) {
      s = inner[1];
      changed = true;
    }
  }
  return s;
}

const PAGE_FROM_URL = [/\/pages\/(\d+)(?:[/?#]|$)/, /[?&]pageId=(\d+)(?:&|#|$)/];

/**
 * The page an action works on. The page the user is viewing (Rovo's context) wins; otherwise the model's
 * `page` input, which must be a numeric page id or a Confluence page link (code extracts the id; the page
 * is then read AS THE USER, so permissions still apply). Short links (/wiki/x/...) and blog posts are not
 * supported: the answer asks for the full page link instead.
 */
export function pageForAction(input: unknown, context: ActionProductContext | undefined): PageChoice {
  const c = context?.confluence;
  const origin = (u: unknown) => {
    try {
      return typeof u === 'string' && u ? new URL(u).origin : undefined;
    } catch {
      return undefined;
    }
  };
  if (c && c.resourceType === 'page' && /^\d+$/.test(String(c.contentId ?? ''))) {
    const siteUrl = origin(c.url);
    return { pageId: String(c.contentId), from: 'context', ...(siteUrl ? { siteUrl } : {}) };
  }
  const raw = cleanPageInput(input);
  if (/^\d{1,20}$/.test(raw)) return { pageId: raw, from: 'input' };
  for (const re of PAGE_FROM_URL) {
    const m = re.exec(raw);
    if (m && /\/wiki\//.test(raw)) {
      const siteUrl = origin(raw);
      return { pageId: m[1], from: 'input', ...(siteUrl ? { siteUrl } : {}) };
    }
  }
  if (c && c.resourceType && c.resourceType !== 'page') return { missing: 'This works on Confluence pages, not on this kind of content. Open the draft page, or give me the link of a Confluence page.' };
  return { missing: 'Which Confluence page should I check? Open the draft page and ask me there, or give me the full link of the page.' };
}
