// "Load demo data" page (Confluence settings, also the app's Get Started page).
// Seeds the fictional Brambleway / Wardloom 3.0 release into this site so the claim checker has
// something to check. Runs as the signed-in user, step by step, and can be re-run safely.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Heading, Link, LoadingButton, SectionMessage, Stack, Text } from '@forge/react';
import { invoke } from '@forge/bridge';

interface StepReport {
  id: string;
  label: string;
  status: 'done' | 'pending';
}

interface DemoMapping {
  projectKey: string;
  spaceKey: string;
  releaseDate: string;
  offsetDays: number;
  keys: Record<string, string>;
  pages: Record<string, string>;
}

interface LoaderReport {
  steps: StepReport[];
  next: number | null;
  done: boolean;
  stopped?: string;
  error?: string;
  warnings: string[];
  mapping?: DemoMapping;
  links?: { jiraProject?: string; draftPage?: string };
}

interface StatusResponse {
  mapping?: DemoMapping;
  projectExists?: boolean;
  projectIsOurs?: boolean;
  error?: string;
}

const MAX_CALLS = 40; // safety net: about 10 minutes of work at most

const App = () => {
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [report, setReport] = useState<LoaderReport | null>(null);
  const [running, setRunning] = useState(false);

  useEffect(() => {
    invoke<StatusResponse>('demoStatus')
      .then((r) => setStatus(r as StatusResponse))
      .catch((e: unknown) => setStatus({ error: String(e) }));
  }, []);

  const load = async () => {
    setRunning(true);
    setReport(null);
    try {
      let from = 0;
      for (let call = 0; call < MAX_CALLS; call++) {
        const r = (await invoke<LoaderReport>('demoRun', { from })) as LoaderReport;
        setReport(r);
        if (r.done || r.stopped || r.error || r.next === null) break;
        from = r.next;
      }
    } catch (e) {
      setReport((prev) => ({ ...(prev ?? { steps: [], next: null, done: false, warnings: [] }), error: String(e) }));
    } finally {
      setRunning(false);
    }
  };

  const mapping = report?.mapping ?? status?.mapping;

  return (
    <Stack space="space.200">
      <Heading size="medium">Lans: load demo data</Heading>
      <Text>
        This creates a fictional company so you can try the claim checker: Jira project WL (Wardloom, release 3.0 with 42
        issues, some of them descoped or closed as Won't Do), Confluence space SHIFT with three decision pages, and a launch
        blog draft that contains four planted mistakes.
      </Text>
      <Text>
        It runs as you, so you need to be a Jira administrator and be allowed to create Confluence spaces. It never changes
        an existing project or space it did not create, and you can run it again safely if it stops halfway.
      </Text>

      {status?.projectExists && !status.projectIsOurs && (
        <SectionMessage appearance="warning" title="A WL project already exists">
          <Text>A Jira project with key WL exists and was not created by this loader. Loading will stop without changing it.</Text>
        </SectionMessage>
      )}

      <LoadingButton appearance="primary" isLoading={running} onClick={load}>
        {mapping ? 'Load demo data again (safe: only adds what is missing)' : 'Load demo data'}
      </LoadingButton>

      {report && (
        <Stack space="space.050">
          {report.steps.map((s, i) => (
            <Text key={s.id}>
              {s.status === 'done' ? '✅' : running && i === (report.next ?? -1) ? '⏳' : '⬜'} {s.label}
            </Text>
          ))}
        </Stack>
      )}

      {report?.stopped && (
        <SectionMessage appearance="warning" title="Stopped, nothing was changed">
          <Text>{report.stopped}</Text>
        </SectionMessage>
      )}
      {report?.error && (
        <SectionMessage appearance="error" title="Loading failed">
          <Text>{report.error}</Text>
          <Text>You can click the button again: finished steps are skipped.</Text>
        </SectionMessage>
      )}
      {report?.warnings?.map((w) => (
        <SectionMessage key={w} appearance="information">
          <Text>{w}</Text>
        </SectionMessage>
      ))}

      {report?.done && (
        <SectionMessage appearance="success" title="Demo data loaded">
          <Text>
            Release 3.0 is dated {report.mapping?.releaseDate}. Open the launch draft and choose "Check launch claims" under its title.
          </Text>
          {report.links?.draftPage && <Link href={report.links.draftPage}>Open the launch draft</Link>}
          {report.links?.jiraProject && <Link href={report.links.jiraProject}>Open Jira project WL</Link>}
        </SectionMessage>
      )}
      {!report && mapping && (
        <SectionMessage appearance="information" title="Demo data is already loaded">
          <Text>
            Project {mapping.projectKey}, space {mapping.spaceKey}, release 3.0 dated {mapping.releaseDate}.
          </Text>
        </SectionMessage>
      )}
      {status?.error && (
        <SectionMessage appearance="error" title="Could not check the site">
          <Text>{status.error}</Text>
        </SectionMessage>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
