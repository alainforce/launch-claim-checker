# Launch Claim Checker

A Forge app for Confluence and Jira. Before a launch post, sales one-pager or release note is
published, it checks every factual claim in the Confluence draft against what engineering actually
shipped in one Jira release, and marks each claim **Supported**, **Contradicted** or **Unverified**,
with links to the evidence.

Built for Atlassian Codegeist 2026.

## How it works

1. **Extract:** the draft is split by section, and each section's factual claims are extracted.
   Opinions ("the best tool") are skipped.
2. **Gather evidence:** only from the release the user picks (a Jira fixVersion): its issues,
   their history (descoped, Won't Do) and the Confluence pages linked to them. Never the whole site.
3. **Judge:** each claim is compared with the most relevant evidence. Every quoted excerpt is checked
   word for word against the source before it is shown.
4. **Second check:** a Contradicted verdict is shown only if an independent second pass agrees.
   Otherwise the claim stays Unverified.

All AI calls use Forge LLMs (Atlassian-hosted Claude): no external API keys, no data leaves Atlassian.
Jira and Confluence are read as the signed-in user, so results respect their permissions.

## Where you can use it

- **Confluence panel** ("Check launch claims"): the main UI. It works without Rovo.
- **Rovo agent** ("Claim checker"): runs the same check in chat and explains the results.
- **MCP server** ("Launch claim checks"): the same three actions as tools for Rovo Studio and
  MCP-compatible clients. [`skills/launch-claim-check/SKILL.md`](skills/launch-claim-check/SKILL.md)
  tells an AI agent how to use them.

Every surface calls the same engine code.

## Design rules

Code comments refer to these as the project rules:

1. The engine is the product: every surface calls the same code.
2. Evidence comes only from the chosen release.
3. Precision over recall: a false Contradicted is the worst outcome, so every Contradicted verdict
   gets a second, independent check.
4. Opinions are skipped; a number without evidence is Unverified, not Contradicted.
5. The panel works without Rovo.
6. Forge LLMs only; the cheapest model that works.
7. Reads run as the user.
8. Drafts are written before the release ships: "not released yet" is never evidence against a claim.
9. Long work runs in async Forge events; results appear progressively.

## Repository layout

| Folder | What it is |
| --- | --- |
| `packages/engine` | The pipeline as pure TypeScript (no Forge imports), unit-tested |
| `packages/check` | Check rules shared by all surfaces: reuse, daily limit, retries, result view |
| `packages/live` | Reads a release and its linked pages from Jira and Confluence |
| `packages/forge` | The Forge LLM adapter and model settings |
| `packages/demo` | The demo data plan (fictional company Brambleway Software, product Wardloom) |
| `mylans` | The Forge app: panel, async workers, Rovo agent, actions, MCP server, demo loader |
| `fixtures/demo` | The demo company's release, pages and launch draft, with the expected results |
| `skills/launch-claim-check` | The open-source skill for AI agents |
| `docs/setup-guide.md` | Step-by-step guide from an empty site to a checked draft |

## Try it

Follow [`docs/setup-guide.md`](docs/setup-guide.md). The app's **Load demo data** page fills an empty
site with a fictional company and a launch draft that contains four planted mistakes.

## Run the tests

Requires Node.js 24.

```sh
npm ci
npm test
npm run typecheck
```

The tests use fakes for Forge, storage and the model, so they make no network calls and cost nothing.

## Deploy your own copy

You need the [Forge CLI](https://developer.atlassian.com/platform/forge/getting-started/) and an
Atlassian Cloud site.

```sh
npm ci
cd mylans
forge register          # gives the app your own app id
forge deploy -e development
forge install -e development --product confluence --site <your-site>.atlassian.net
```

Then connect Jira to the installation when asked. `LANS_DAILY_CHECK_LIMIT` (a Forge environment
variable) sets how many new checks each site can start per day.

## Licence

MIT, see [LICENSE](LICENSE).
