// fwai: upstream server features fwai keeps off (docs/fwai/upstream-ledger.tsv).

/**
 * Upstream sends outside agents' sign-ins that arrive on the T3 Connect address to the hosted
 * app's /approve-agent, approved with the T3 Connect account. fwai keeps the sign-in code page.
 */
export const FWAI_HOSTED_AGENT_APPROVAL = false;

/**
 * Upstream lets agents report T3 Code problems to the T3 team through its product analytics. fwai
 * sends no analytics by default, so a report would reach nobody; the beta setting stays hidden.
 */
export const FWAI_AGENT_FEEDBACK = false;

/**
 * Upstream links environments to each other (peer links: linked environments, moving a thread to
 * another machine, delegating there). fwai links threads across accounts its own way, so the
 * server refuses peer link RPCs and routes and registers none of their MCP tools.
 */
export const FWAI_PEER_LINKS = false;

/**
 * Upstream reads secrets from secret providers (1Password through the `op` CLI). fwai keeps
 * secrets in its own vault (/settings/secrets), so no driver runs and the provider RPCs refuse.
 */
export const FWAI_SECRET_PROVIDERS = false;
