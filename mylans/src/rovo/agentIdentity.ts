// The Rovo agent's key and name, for the panel's "Discuss in Rovo" button: rovo.open() needs both.
// They MUST equal the manifest's rovo:agent `key` and `name`; agent.test.ts fails if they differ.
// To rename the agent: change `name:` in manifest.yml and AGENT_NAME here (nowhere else).
// Import-free on purpose: the panel's frontend bundle imports this file.

export const AGENT_KEY = 'lans-claim-agent';
export const AGENT_NAME = 'Claim checker';

/**
 * The first message of the chat the button opens (visible to the user, so no ids). It asks for the latest
 * check of the page (not one release + version: the panel shows the latest check too). The page comes from
 * Rovo's page context: confirmed on 2026-11-20 (the chat opened by this button sent confluence.resourceType
 * "page" + contentId to the action, and Rovo showed "Context: <page title>").
 */
export const DISCUSS_PROMPT = 'Show the results of my last claim check on this page and explain each mistake with its evidence.';
