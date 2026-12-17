import type {
  EnvironmentId,
  FwaiSyncBindingRegistration,
  FwaiSyncBindingView,
  FwaiSyncDesktopBridge,
} from "@t3tools/contracts";
import { createFwaiSyncAgentUrlReader } from "@t3tools/client-runtime/state/fwai-sync-agent-url";
import {
  createFwaiSyncFlushResponder,
  type FwaiSyncFlushAnswer,
} from "@t3tools/client-runtime/state/fwai-sync-flush-responder";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSession } from "../../state/session";
import { desktopSyncBridge } from "./desktopSyncState";

const readSyncAgentUrl = createFwaiSyncAgentUrlReader({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  preparedConnectionAtom: environmentSession.preparedConnectionValueAtom,
});

const serveFlushes = createFwaiSyncFlushResponder({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
});

const registrationOf = ({ binding }: FwaiSyncBindingView): FwaiSyncBindingRegistration => ({
  bindingId: binding.id,
  remotePath: binding.remotePath,
  ...(binding.remoteProjectId === undefined ? {} : { remoteProjectId: binding.remoteProjectId }),
  ignores: binding.ignores,
});

const flushAnswer = async (
  sync: FwaiSyncDesktopBridge,
  bindingId: string,
): Promise<FwaiSyncFlushAnswer> => {
  try {
    const result = await sync.flush(bindingId);
    return {
      flushed: result.flushed,
      conflicts: result.status.conflicts.slice(0, 200),
      problems: result.status.problems.slice(0, 200),
      error: null,
      ...(result.events === undefined ? {} : { events: result.events.slice(-200) }),
    };
  } catch (error) {
    return {
      flushed: false,
      conflicts: [],
      problems: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

/**
 * Registers each environment's bindings with it and answers its flushes before agent turns.
 * One channel per environment, reopened only when that environment's bindings change.
 */
function startFlushResponders(sync: FwaiSyncDesktopBridge): () => void {
  const open = new Map<EnvironmentId, { readonly key: string; readonly close: () => void }>();
  let stopped = false;
  let listing = Promise.resolve();

  const refresh = () => {
    listing = listing.then(async () => {
      const views = await sync.listBindings().catch(() => null);
      if (stopped || views === null) return;
      const byEnvironment = new Map<EnvironmentId, FwaiSyncBindingRegistration[]>();
      for (const view of views) {
        const registrations = byEnvironment.get(view.binding.environmentId) ?? [];
        registrations.push(registrationOf(view));
        byEnvironment.set(view.binding.environmentId, registrations);
      }
      // An environment whose last binding went keeps an empty channel, so it forgets them.
      for (const environmentId of new Set([...open.keys(), ...byEnvironment.keys()])) {
        const registrations = byEnvironment.get(environmentId) ?? [];
        const key = JSON.stringify(registrations);
        const current = open.get(environmentId);
        if (current?.key === key) continue;
        current?.close();
        open.set(environmentId, {
          key,
          close: serveFlushes(environmentId, registrations, (bindingId) =>
            flushAnswer(sync, bindingId),
          ),
        });
      }
    });
  };

  const unsubscribe = sync.onBindingsChanged(refresh);
  refresh();
  return () => {
    stopped = true;
    unsubscribe();
    for (const channel of open.values()) channel.close();
    open.clear();
  };
}

/**
 * Answers the desktop's requests for a cloud environment's sync agent URL, and keeps each
 * environment told which folders this desktop syncs with it. The desktop main process holds no
 * environment credentials; this window owns them and the chosen route.
 */
export function startFwaiDesktopSyncHost(): () => void {
  const sync = desktopSyncBridge();
  // The local server holds its own link to the environment and answers both itself.
  if (!sync || sync.runsInServer?.() === true) return () => {};
  const stopAccess = sync.onAgentAccessRequest(({ requestId, environmentId }) => {
    void readSyncAgentUrl(environmentId).then((url) => sync.resolveAgentAccess(requestId, url));
  });
  const stopResponders = startFlushResponders(sync);
  return () => {
    stopAccess();
    stopResponders();
  };
}
