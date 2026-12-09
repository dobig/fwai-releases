// fwai: upstream thread groups stay off on the server, not only in the UI.
import type { ServerSettings } from "@t3tools/contracts";

import { FWAI_THREAD_GROUPS } from "./fwaiFeatures.ts";
import { withoutPeerLinks } from "./peerLinksOff.ts";

/**
 * Upstream gates every thread group path (`thread.group.set`, groups on new and forked threads,
 * `t3_thread_group`, groups in thread reads) on this setting; fwai holds it off whatever
 * settings.json says.
 */
const withoutThreadGroups = (settings: ServerSettings): ServerSettings =>
  FWAI_THREAD_GROUPS || !settings.threadGroupsEnabled
    ? settings
    : { ...settings, threadGroupsEnabled: false };

/** Every upstream setting fwai holds off, applied where the server reads its settings. */
export const withoutFwaiOffFeatures = (settings: ServerSettings): ServerSettings =>
  withoutThreadGroups(withoutPeerLinks(settings));
