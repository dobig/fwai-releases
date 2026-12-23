// fwai: upstream features fwai keeps off. Each is unregistered at its source too; these hide the
// controls that would otherwise switch them on (docs/fwai/upstream-ledger.tsv).
import { isFocusBuild } from "./fwai/focus/focusAvailability";

/** Upstream's links between environments (peer links), separate from fwai's linked threads. */
export const FWAI_PEER_LINKS = false;

/** Upstream asks users to star pingdotgg/t3code on GitHub after a few prompts. */
export const FWAI_GITHUB_STAR_PROMPT = false;

/**
 * Upstream's "Use in another app" (MCP over the T3 Connect tunnel) and approving outside agents'
 * sign-ins with the T3 Connect account (/approve-agent); both rely on upstream's Connect and peer
 * pairing flows.
 */
export const FWAI_CONNECT_MCP_ACCESS = false;

/** fwai publishes only stable releases, so About offers no Nightly update track. */
export const FWAI_UPDATE_TRACK = false;

/** Upstream's Labs thread groups, next to fwai's link groups; the server holds the setting off. */
export const FWAI_THREAD_GROUPS = false;

/** fwai's Focus view (dobig/fwai_code#683): local dev and staging builds only, behind a Labs switch. */
export const FWAI_FOCUS = isFocusBuild({
  dev: import.meta.env.DEV,
  stage: import.meta.env.VITE_T3CODE_FWAI_STAGE,
});
