// The demo fixtures (fixtures/demo), bundled into the app by the Forge bundler (JSON imports).
// The same files drive the engine tests and the eval, so the loader seeds exactly what was evaluated.

import type { ConfluencePageInput, ReleaseInput } from '@lans/engine';
import companyJson from '../../../fixtures/demo/company.json';
import releaseJson from '../../../fixtures/demo/jira-release.json';
import pagesJson from '../../../fixtures/demo/confluence-pages.json';
import draftJson from '../../../fixtures/demo/launch-draft.json';

export interface CompanyFixture {
  company: string;
  product: string;
  productDescription: string;
  jiraProjectKey: string;
  confluenceSpaceKey: string;
  releaseUnderReview: string;
  nextRelease: string;
}

export interface DraftFixture {
  id: string;
  title: string;
  spaceKey: string;
  status: string;
  body: string;
}

export interface DemoFixtures {
  company: CompanyFixture;
  release: ReleaseInput;
  pages: { pages: ConfluencePageInput[] };
  draft: DraftFixture;
}

export const fixtures: DemoFixtures = {
  company: companyJson as CompanyFixture,
  release: releaseJson as unknown as ReleaseInput,
  pages: pagesJson as { pages: ConfluencePageInput[] },
  draft: draftJson as DraftFixture,
};
