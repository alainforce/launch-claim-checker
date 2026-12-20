// "Check launch claims" panel (Confluence byline item, opens as an xlarge modal).
// Pick the Jira project and release the page is about, start a check, and watch the results arrive,
// grouped by sentence: one row per sentence, wrong sentences first-class (red), details on demand.
// The backend runs as the signed-in user; the frontend never sends who the user is.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import ForgeReconciler, { Box, Button, Heading, Inline, Link, LoadingButton, Lozenge, ProgressBar, SectionMessage, Select, Spinner, Stack, Text } from '@forge/react';
import { invoke, rovo, view as bridgeView } from '@forge/bridge';
import { reasonParts } from '@lans/check/reason';
import { AGENT_KEY, AGENT_NAME, DISCUSS_PROMPT } from '../rovo/agentIdentity';

// --- Types (mirroring @lans/check's CheckView; the frontend bundle imports no backend code) -------

type Verdict = 'Supported' | 'Contradicted' | 'Unverified' | 'Skipped' | 'Error' | 'pending' | 'verifying';
type SentenceVerdict = 'OK' | 'has-mistake' | 'unverified' | 'error' | 'pending' | 'opinion' | 'no-claims';

interface ExcerptView {
  evidenceId: string;
  text: string;
}
interface ClaimView {
  id: string;
  text: string;
  verdict: Verdict;
  reason?: string;
  citations: string[];
  found?: ExcerptView;
  confirmed?: ExcerptView;
  /** The second check confirmed with the same excerpt from the same source: shown once. */
  confirmedSame?: boolean;
}
interface SentenceView {
  index: number;
  text: string;
  verdict: SentenceVerdict;
  claims: ClaimView[];
}
interface CheckView {
  runId: string;
  status: 'extracting' | 'judging' | 'done' | 'error';
  error?: string;
  projectKey: string;
  release: string;
  pageVersion: number;
  createdAt: string;
  notes: string[];
  progress: { done: number; total: number };
  sentences: SentenceView[];
  outside: ClaimView[];
  /** One count per row state; they add up to the number of sentences. */
  counts: { mistakes: number; unverified: number; ok: number; opinions: number; noClaims: number; errors: number; pending: number };
}
interface EvidenceLabel {
  label: string;
  href?: string;
}
type StatusResponse =
  | { none: true }
  | { view: CheckView; evidence: Record<string, EvidenceLabel>; pageTitle: string; currentPageVersion?: number }
  | { error: string };
type StartResponse = { runId: string; reused: boolean } | { quotaReached: string } | { error: string };
/** Mirrors @lans/check QuotaInfo: the daily limit and its texts come from the resolver, never from here. */
type QuotaInfo = { limit: number; used: number; left: number; summary: string; recheckText: string; canStart: boolean };
interface Option {
  label: string;
  value: string;
}

const POLL_MS = 2500;

const call = async <T,>(name: string, payload?: object): Promise<T> => (await invoke<T>(name, payload)) as T;

// --- Small presentational pieces --------------------------------------------------------------------

const SENTENCE_BADGE: Record<SentenceVerdict, { text: string; appearance: 'removed' | 'moved' | 'success' | 'default' | 'inprogress' }> = {
  'has-mistake': { text: 'Mistake', appearance: 'removed' },
  unverified: { text: 'Unverified', appearance: 'moved' },
  OK: { text: 'OK', appearance: 'success' },
  error: { text: "Couldn't check", appearance: 'default' },
  pending: { text: 'Checking', appearance: 'inprogress' },
  opinion: { text: 'Opinion, not checked', appearance: 'default' },
  'no-claims': { text: 'No checkable claim', appearance: 'default' },
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const CLAIM_BADGE: Record<Verdict, { text: string; appearance: 'removed' | 'moved' | 'success' | 'default' | 'inprogress' }> = {
  Contradicted: { text: 'Contradicted', appearance: 'removed' },
  Unverified: { text: 'Unverified', appearance: 'moved' },
  Supported: { text: 'Supported', appearance: 'success' },
  Skipped: { text: 'Opinion, not checked', appearance: 'default' },
  Error: { text: "Couldn't check", appearance: 'default' },
  pending: { text: 'Checking', appearance: 'inprogress' },
  verifying: { text: 'Double-checking', appearance: 'inprogress' },
};

const Evidence = ({ id, evidence }: { id: string; evidence: Record<string, EvidenceLabel> }) => {
  const e = evidence[id];
  if (e?.href) {
    return (
      <Link href={e.href} openNewTab>
        {e.label}
      </Link>
    );
  }
  return <Text as="span">{e?.label ?? id}</Text>;
};

/** A model reason with each known page:<id> shown as that page's title, linked (display only). */
const Reason = ({ reason, evidence }: { reason: string; evidence: Record<string, EvidenceLabel> }) => (
  <Text>
    {reasonParts(reason, evidence).map((p, i) => ('evidenceId' in p ? <Evidence key={i} id={p.evidenceId} evidence={evidence} /> : p.text))}
  </Text>
);

const Excerpt = ({ label, excerpt, evidence }: { label: string; excerpt: ExcerptView; evidence: Record<string, EvidenceLabel> }) => (
  <Stack space="space.050">
    <Inline space="space.050" shouldWrap>
      <Text as="strong">{label}</Text>
      <Evidence id={excerpt.evidenceId} evidence={evidence} />
    </Inline>
    <Text as="em">“{excerpt.text}”</Text>
  </Stack>
);

const ClaimDetails = ({ claim, evidence }: { claim: ClaimView; evidence: Record<string, EvidenceLabel> }) => (
  <Box padding="space.100" backgroundColor="color.background.neutral.subtle">
    <Stack space="space.100">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Lozenge appearance={CLAIM_BADGE[claim.verdict].appearance}>{CLAIM_BADGE[claim.verdict].text}</Lozenge>
        <Text>{claim.text}</Text>
      </Inline>
      {claim.reason && <Reason reason={claim.reason} evidence={evidence} />}
      {claim.found && <Excerpt label={claim.confirmedSame ? 'Evidence' : 'Found in'} excerpt={claim.found} evidence={evidence} />}
      {claim.confirmedSame && <Text size="small">Confirmed by an independent second check.</Text>}
      {claim.confirmed && <Excerpt label="Confirmed by" excerpt={claim.confirmed} evidence={evidence} />}
      {claim.verdict === 'Unverified' && claim.citations.length > 0 && (
        <Inline space="space.050" shouldWrap>
          <Text as="strong">Looked at</Text>
          {claim.citations.map((c) => (
            <Evidence key={c} id={c} evidence={evidence} />
          ))}
        </Inline>
      )}
    </Stack>
  </Box>
);

const SentenceRow = ({ sentence, evidence, open, onToggle }: { sentence: SentenceView; evidence: Record<string, EvidenceLabel>; open: boolean; onToggle: () => void }) => (
  <Box padding="space.100" backgroundColor={sentence.verdict === 'has-mistake' ? 'color.background.danger' : undefined}>
    <Stack space="space.100">
      <Inline space="space.100" alignBlock="center" spread="space-between">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Lozenge appearance={SENTENCE_BADGE[sentence.verdict].appearance} isBold={sentence.verdict === 'has-mistake'}>
            {SENTENCE_BADGE[sentence.verdict].text}
          </Lozenge>
          <Text>{sentence.text}</Text>
        </Inline>
        {sentence.claims.length > 0 && (
          <Button appearance="subtle" spacing="compact" onClick={onToggle}>
            {open ? 'Hide details' : `Details (${sentence.claims.length})`}
          </Button>
        )}
      </Inline>
      {open && sentence.claims.map((c) => <ClaimDetails key={c.id} claim={c} evidence={evidence} />)}
    </Stack>
  </Box>
);

// --- App -------------------------------------------------------------------------------------------

const App = () => {
  const [projects, setProjects] = useState<Option[] | null>(null);
  const [project, setProject] = useState<Option | null>(null);
  const [releases, setReleases] = useState<Option[] | null>(null);
  const [release, setRelease] = useState<Option | null>(null);
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [message, setMessage] = useState<{ appearance: 'error' | 'warning' | 'information'; text: string } | null>(null);
  const [starting, setStarting] = useState(false);
  const [open, setOpen] = useState<Record<number, boolean>>({});
  const [confirmRecheck, setConfirmRecheck] = useState(false);
  const [quota, setQuota] = useState<QuotaInfo | null>(null);
  // "Discuss in Rovo": shown only when Rovo is on for this site (the panel works without Rovo: decision 5).
  const [rovoEnabled, setRovoEnabled] = useState(false);
  useEffect(() => {
    rovo
      .isEnabled()
      .then((on) => setRovoEnabled(on === true))
      .catch(() => setRovoEnabled(false));
  }, []);
  // Development-only tools (the resolver says whether this environment allows them).
  const [devTools, setDevTools] = useState(false);
  const [measuring, setMeasuring] = useState(false);
  const [measurement, setMeasurement] = useState<string | null>(null);
  const refreshQuota = useCallback(async () => {
    const q = await call<QuotaInfo | { error: string }>('quotaStatus');
    if (!('error' in q)) setQuota(q);
  }, []);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const view = status && 'view' in status ? status.view : null;
  const evidence = status && 'view' in status ? status.evidence : {};
  const currentPageVersion = status && 'view' in status ? status.currentPageVersion : undefined;
  const [knownPageVersion, setKnownPageVersion] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (currentPageVersion) setKnownPageVersion(currentPageVersion);
  }, [currentPageVersion]);

  const poll = useCallback(async (runId: string, withPageVersion = false) => {
    if (pollTimer.current) clearTimeout(pollTimer.current);
    const r = await call<StatusResponse>('checkStatus', { runId, withPageVersion });
    setStatus((prev) => (withPageVersion || !prev || !('view' in prev) || !('view' in r) ? r : { ...r, currentPageVersion: prev.currentPageVersion }));
    if ('view' in r && (r.view.status === 'extracting' || r.view.status === 'judging')) {
      pollTimer.current = setTimeout(() => void poll(runId), POLL_MS);
    }
  }, []);

  // On open: the user's last check on this page (if any), the page's current version, and the projects.
  useEffect(() => {
    (async () => {
      try {
        const [last, p] = await Promise.all([call<StatusResponse>('checkStatus', { withPageVersion: true }), call<{ projects?: { key: string; name: string }[]; error?: string }>('listProjects'), refreshQuota()]);
        void call<{ enabled?: boolean }>('devTools').then((d) => setDevTools(!!d.enabled));
        setStatus(last);
        if (p.error) setMessage({ appearance: 'error', text: p.error });
        const options = (p.projects ?? []).map((x) => ({ label: `${x.name} (${x.key})`, value: x.key }));
        setProjects(options);
        if ('view' in last) {
          setProject(options.find((o) => o.value === last.view.projectKey) ?? null);
          setRelease({ label: last.view.release, value: last.view.release });
          if (last.view.status === 'extracting' || last.view.status === 'judging') void poll(last.view.runId);
          // Mistakes open by default: they are what the writer has to fix.
          setOpen(Object.fromEntries(last.view.sentences.filter((s) => s.verdict === 'has-mistake').map((s) => [s.index, true])));
        }
      } catch (e) {
        setMessage({ appearance: 'error', text: String(e) });
      }
    })();
    return () => {
      if (pollTimer.current) clearTimeout(pollTimer.current);
    };
  }, [poll, refreshQuota]);

  // Releases of the chosen project (unreleased first).
  useEffect(() => {
    if (!project) return;
    setReleases(null);
    call<{ releases?: { name: string; released: boolean; releaseDate?: string }[]; error?: string }>('listReleases', { projectKey: project.value }).then((r) => {
      if (r.error) setMessage({ appearance: 'error', text: r.error });
      setReleases((r.releases ?? []).map((v) => ({ label: `${v.name}${v.releaseDate ? ` (${v.released ? 'released' : 'planned'} ${v.releaseDate})` : v.released ? ' (released)' : ''}`, value: v.name })));
    });
  }, [project]);

  // Open newly confirmed mistakes as they arrive.
  useEffect(() => {
    if (!view) return;
    setOpen((prev) => {
      const next = { ...prev };
      for (const s of view.sentences) if (s.verdict === 'has-mistake' && next[s.index] === undefined) next[s.index] = true;
      return next;
    });
  }, [view]);

  const start = async (recheck: boolean) => {
    if (!project || !release) return;
    setStarting(true);
    setMessage(null);
    try {
      const r = await call<StartResponse>('startCheck', { projectKey: project.value, release: release.value, recheck });
      if ('error' in r) setMessage({ appearance: 'error', text: r.error });
      else if ('quotaReached' in r) setMessage({ appearance: 'warning', text: r.quotaReached });
      else {
        if (r.reused) setMessage({ appearance: 'information', text: 'Showing your earlier check of this page version. Use Re-check to run it again.' });
        setOpen({});
        await poll(r.runId, true);
      }
    } catch (e) {
      setMessage({ appearance: 'error', text: String(e) });
    } finally {
      setStarting(false);
      void refreshQuota();
    }
  };

  const measure = async () => {
    if (!project || !release) return;
    setMeasuring(true);
    try {
      const r = await call<{ pageMs: number; runs: { concurrency: number; timing?: Record<string, number>; error?: string }[] } | { error: string }>('devMeasureRead', { projectKey: project.value, release: release.value });
      if ('error' in r) setMeasurement(`Error: ${r.error}`);
      else {
        const runs = r.runs.map((x) => (x.timing ? `c=${x.concurrency}: total ${x.timing.totalMs} ms (meta ${x.timing.metaMs}, search ${x.timing.searchMs}/${x.timing.searchCalls} calls, per-issue ${x.timing.perIssueMs}/${x.timing.perIssueCalls} calls for ${x.timing.issues} issues, pages ${x.timing.pagesMs}/${x.timing.pages})` : `c=${x.concurrency}: ${x.error}`));
        setMeasurement([`page ${r.pageMs} ms`, ...runs].join(' | '));
      }
    } finally {
      setMeasuring(false);
    }
  };

  /** Open Rovo chat with the agent and ask it about this page's latest check, then close this modal. */
  const discuss = async () => {
    try {
      await rovo.open({ type: 'forge', agentKey: AGENT_KEY, agentName: AGENT_NAME, prompt: DISCUSS_PROMPT });
      await bridgeView.close().catch(() => undefined);
    } catch {
      setMessage({ appearance: 'warning', text: `Rovo chat could not be opened from here. Open Rovo chat and choose the agent "${AGENT_NAME}".` });
    }
  };

  const running = !!view && (view.status === 'extracting' || view.status === 'judging');
  const sameChoice = !!view && view.projectKey === project?.value && view.release === release?.value;
  const stale = !!view && !!knownPageVersion && knownPageVersion > view.pageVersion;

  return (
    <Stack space="space.200">
      <Heading size="small">Check this draft against what shipped</Heading>
      <Text>Every factual claim on this page is checked against the Jira release you pick and the pages linked to its issues.</Text>

      <Inline space="space.200" alignBlock="end" shouldWrap>
        <Box xcss={{ minWidth: '280px' }}>
          <Stack space="space.050">
            <Text as="strong">Jira project</Text>
            <Select inputId="project" isSearchable isLoading={projects === null} options={projects ?? []} value={project} placeholder="Choose a project" onChange={(o: Option) => { setProject(o); setRelease(null); }} />
          </Stack>
        </Box>
        <Box xcss={{ minWidth: '240px' }}>
          <Stack space="space.050">
            <Text as="strong">Release this page is about</Text>
            <Select inputId="release" isDisabled={!project} isLoading={!!project && releases === null} options={releases ?? []} value={release} placeholder="Choose a release" onChange={(o: Option) => setRelease(o)} />
          </Stack>
        </Box>
        <LoadingButton appearance="primary" isLoading={starting} isDisabled={!project || !release || running} onClick={() => void start(false)}>
          Check claims
        </LoadingButton>
        {view && sameChoice && !running && !confirmRecheck && (
          <Button
            isDisabled={starting}
            onClick={() => {
              setConfirmRecheck(true);
              void refreshQuota();
            }}
          >
            Re-check
          </Button>
        )}
      </Inline>
      {quota && <Text>{quota.summary}</Text>}

      {/* Development only: time the start's reads (no check, no quota, no LLM). */}
      {devTools && (
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <LoadingButton appearance="subtle" spacing="compact" isLoading={measuring} isDisabled={!project || !release} onClick={() => void measure()}>
            Measure read time (development only)
          </LoadingButton>
          {measurement && <Text size="small">{measurement}</Text>}
        </Inline>
      )}

      {/* Re-check spends tokens and one of the site's daily checks: ask first. */}
      {confirmRecheck && (
        <SectionMessage appearance="warning" title="Re-check this page?">
          <Stack space="space.100">
            <Text>{quota ? quota.recheckText : 'Runs a new check and uses one of the site\'s daily checks.'}</Text>
            <Inline space="space.100">
              <Button
                appearance="warning"
                isDisabled={starting || (!!quota && !quota.canStart)}
                onClick={() => {
                  setConfirmRecheck(false);
                  void start(true);
                }}
              >
                Re-check
              </Button>
              <Button appearance="subtle" onClick={() => setConfirmRecheck(false)}>
                Cancel
              </Button>
            </Inline>
          </Stack>
        </SectionMessage>
      )}

      {message && (
        <SectionMessage appearance={message.appearance}>
          <Text>{message.text}</Text>
        </SectionMessage>
      )}
      {status && 'error' in status && (
        <SectionMessage appearance="error">
          <Text>{status.error}</Text>
        </SectionMessage>
      )}
      {stale && (
        <SectionMessage appearance="warning" title="The page changed since this check">
          <Text>
            This check is of version {view!.pageVersion}; the page is now at version {knownPageVersion}. Use Re-check to check the current text.
          </Text>
        </SectionMessage>
      )}

      {view && view.status === 'error' && (
        <SectionMessage appearance="error" title="The check could not be completed">
          <Text>{view.error ?? 'Unknown error'}</Text>
        </SectionMessage>
      )}

      {view && view.status !== 'error' && (
        <Stack space="space.150">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Text as="strong">
              {view.projectKey} {view.release}, page version {view.pageVersion}:
            </Text>
            {view.status === 'extracting' ? (
              <Inline space="space.100" alignBlock="center">
                <Spinner size="small" label="Finding claims" />
                <Text>Finding the claims on this page…</Text>
              </Inline>
            ) : (
              <Inline space="space.100" shouldWrap>
                {/* One badge per row state: shown badges always add up to the number of sentences. */}
                <Lozenge appearance="removed" isBold>{`${view.counts.mistakes} with mistakes`}</Lozenge>
                <Lozenge appearance="moved">{`${view.counts.unverified} unverified`}</Lozenge>
                <Lozenge appearance="success">{`${view.counts.ok} OK`}</Lozenge>
                {view.counts.opinions > 0 && <Lozenge>{`${plural(view.counts.opinions, 'opinion', 'opinions')} (not checked)`}</Lozenge>}
                {view.counts.noClaims > 0 && <Lozenge>{`${view.counts.noClaims} with no checkable claim`}</Lozenge>}
                {view.counts.errors > 0 && <Lozenge>{`${view.counts.errors} couldn't be checked`}</Lozenge>}
                {view.counts.pending > 0 && <Lozenge appearance="inprogress">{`${view.counts.pending} checking`}</Lozenge>}
                {running && <Text>{`${view.progress.done} of ${view.progress.total} claims checked`}</Text>}
                {view.status === 'done' && rovoEnabled && (
                  <Button appearance="default" spacing="compact" onClick={() => void discuss()}>
                    Discuss in Rovo
                  </Button>
                )}
              </Inline>
            )}
          </Inline>
          {running && view.status === 'judging' && <ProgressBar value={view.progress.total ? view.progress.done / view.progress.total : 0} />}

          {view.sentences.map((s) => (
            <SentenceRow key={s.index} sentence={s} evidence={evidence} open={!!open[s.index]} onToggle={() => setOpen((o) => ({ ...o, [s.index]: !o[s.index] }))} />
          ))}
          {view.outside.map((c) => (
            <ClaimDetails key={c.id} claim={c} evidence={evidence} />
          ))}

          {view.notes.length > 0 && (
            <SectionMessage appearance="information" title="About the evidence">
              {view.notes.map((n) => (
                <Text key={n}>{n}</Text>
              ))}
            </SectionMessage>
          )}
        </Stack>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
