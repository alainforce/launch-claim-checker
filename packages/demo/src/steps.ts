// The loader's steps, in run order. Every step is idempotent and re-checks the site before acting,
// so a run can always resume (storage is a cache, never the source of truth).

export interface SeedStep {
  id: SeedStepId;
  label: string;
  /** Steps whose results this one needs. */
  needs: SeedStepId[];
}

export type SeedStepId =
  | 'preflight'
  | 'project'
  | 'versions'
  | 'issues'
  | 'fixVersionMoves'
  | 'statuses'
  | 'wontDo'
  | 'space'
  | 'pages'
  | 'draftState'
  | 'remoteLinks'
  | 'mapping';

export const SEED_STEPS: readonly SeedStep[] = [
  { id: 'preflight', label: 'Check that WL and SHIFT are free (or ours)', needs: [] },
  { id: 'project', label: 'Create Jira project WL', needs: ['preflight'] },
  { id: 'versions', label: 'Create releases 3.0 and 3.1', needs: ['project'] },
  { id: 'issues', label: 'Create 42 issues', needs: ['versions'] },
  { id: 'fixVersionMoves', label: 'Move descoped and pulled-in issues between releases', needs: ['issues'] },
  { id: 'statuses', label: 'Set issue statuses', needs: ['issues'] },
  { id: 'wontDo', label: "Close the holiday-pay bug as Won't Do", needs: ['statuses'] },
  { id: 'space', label: 'Create Confluence space SHIFT', needs: ['preflight'] },
  { id: 'pages', label: 'Create decision pages and the launch draft', needs: ['space', 'issues'] },
  { id: 'draftState', label: 'Mark the launch draft as "Rough draft"', needs: ['pages'] },
  { id: 'remoteLinks', label: 'Link issues to decision pages', needs: ['issues', 'pages'] },
  { id: 'mapping', label: 'Save the fixture-to-live mapping', needs: ['issues', 'pages', 'versions'] },
];
