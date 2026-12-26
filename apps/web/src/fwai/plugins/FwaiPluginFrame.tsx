// fwai: one plugin's view on desktop and web. A sandboxed srcdoc relay frames the signed plugin
// document (see fwaiPluginRelayDocument.ts); this component connects the relay to the shared
// bridge host and feeds it KV and thread changes from the app's own push streams.
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type FwaiPluginHost, makeFwaiPluginHost } from "@t3tools/client-runtime/fwai/plugins/host";
import {
  diffFwaiPluginKv,
  diffFwaiPluginThreads,
  type FwaiPluginState,
  fwaiPluginThreadEntries,
  type FwaiPluginThreadEntry,
  isFwaiPluginThread,
} from "@t3tools/client-runtime/fwai/plugins/pluginState";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, FwaiPluginSummary, ThreadId } from "@t3tools/contracts";
import { MCP_APP_COLOR_SCHEME_PARAM } from "@t3tools/shared/mcpApp";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, Var } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { useLongLivedAssetUrl } from "../../assets/longLivedAssetUrls";
import { APP_BASE_NAME } from "../../branding";
import { isConfirmDialogActive } from "../../confirmDialog";
import { isElectron } from "../../env";
import { useHtmlRenderTheme } from "../../hooks/useHtmlRenderTheme";
import { useStableCallback } from "../../hooks/useStableCallback";
import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProjects, readThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  FWAI_PLUGIN_FRAME_SANDBOX,
  fwaiPluginRelayDocument,
  type FwaiPluginRelayMessage,
} from "./fwaiPluginRelayDocument";
import {
  isFwaiPluginWriteConfirmActive,
  requestFwaiPluginWriteConfirm,
} from "./FwaiPluginWriteConfirm";
import { fwaiPlugins } from "./pluginState";

const QUIET = { reportFailure: false, reportDefect: false } as const;

async function settle<A>(result: Promise<AsyncResult.AsyncResult<A, unknown>>): Promise<A> {
  const settled = await result;
  if (AsyncResult.isSuccess(settled)) return settled.value;
  if (AsyncResult.isFailure(settled)) throw squashAtomCommandFailure(settled);
  throw new Error("The request did not finish.");
}

const isRelayMessage = (data: unknown, token: string): data is FwaiPluginRelayMessage =>
  typeof data === "object" &&
  data !== null &&
  (data as { readonly fwaiRelay?: unknown }).fwaiRelay === token;

export function FwaiPluginFrame(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: FwaiPluginSummary & {
    readonly activeRevision: string;
    readonly manifest: NonNullable<FwaiPluginSummary["manifest"]>;
  };
}) {
  const gt = useGT();
  const theme = useHtmlRenderTheme();
  const navigate = useNavigate();
  const [documentId] = useState(randomUUID);
  const [token] = useState(randomUUID);
  const [stopped, setStopped] = useState<FwaiPluginRelayMessage & { stop: string }>();
  const hostRef = useRef<FwaiPluginHost | null>(null);
  const { environmentId, plugin } = props;
  const name = plugin.manifest.name;

  // The frame keeps its first document: a re-minted URL would reload the plugin.
  const [relay, setRelay] = useState<string | null>(null);
  const asset = useLongLivedAssetUrl(relay === null ? environmentId : null, {
    _tag: "fwai-plugin",
    pluginId: plugin.id,
    contentRevision: plugin.activeRevision,
    mcpAppDocumentId: documentId,
  });
  if (relay === null && asset._tag === "Success" && asset.mcpAppDocumentProof !== undefined) {
    const src = new URL(asset.url);
    src.searchParams.set(MCP_APP_COLOR_SCHEME_PARAM, theme.appearance);
    setRelay(
      fwaiPluginRelayDocument({
        src: src.toString(),
        token,
        proof: asset.mcpAppDocumentProof,
      }),
    );
  }

  const readLive = useStableCallback(() => ({ theme, plugin, navigate }));

  const attachFrame = useStableCallback((frame: HTMLIFrameElement) => {
    if (relay === null) return;
    const post = (message: unknown) =>
      frame.contentWindow?.postMessage({ fwaiRelay: token, message }, "*");
    const host = makeFwaiPluginHost({
      plugin: {
        pluginId: plugin.id,
        environmentId,
        name,
        version: plugin.manifest.version,
      },
      platform: isElectron ? "desktop" : "web",
      post,
      context: () => ({
        theme: { appearance: readLive().theme.appearance, variables: readLive().theme.variables },
        locale: navigator.language,
      }),
      permissions: () => readLive().plugin.approvedPermissions,
      isVisible: () =>
        document.visibilityState === "visible" && frame.isConnected && frame.clientWidth > 0,
      isConfirmDialogActive: () => isConfirmDialogActive() || isFwaiPluginWriteConfirmActive(),
      confirmWrite: (request, signal) =>
        requestFwaiPluginWriteConfirm(request, signal) ?? Promise.resolve(undefined),
      read: (op) =>
        settle(
          runAtomCommand(
            appAtomRegistry,
            fwaiPlugins.bridgeRead,
            { environmentId, input: { pluginId: plugin.id, op } },
            QUIET,
          ),
        ),
      write: (op) =>
        settle(
          runAtomCommand(
            appAtomRegistry,
            fwaiPlugins.bridgeWrite,
            { environmentId, input: { pluginId: plugin.id, op } },
            QUIET,
          ),
        ),
      generate: (request) =>
        settle(
          runAtomCommand(
            appAtomRegistry,
            fwaiPlugins.bridgeModelGenerate,
            { environmentId, input: { pluginId: plugin.id, ...request } },
            QUIET,
          ),
        ),
      projects: () =>
        readProjects()
          .filter((project) => project.environmentId === environmentId)
          .map((project) => ({ id: project.id, name: project.title })),
      threadTitle: async (threadId) => {
        const shell = readThreadShell(scopeThreadRef(environmentId, threadId as ThreadId));
        if (shell !== null) return isFwaiPluginThread(shell) ? shell.title : null;
        // The shell leaves out older settled threads and has new ones only once their delta lands.
        const family = await executeAtomQuery(
          appAtomRegistry,
          orchestrationEnvironment.threadFamily({
            environmentId,
            input: { threadId: threadId as ThreadId },
          }),
          { ...QUIET, refresh: true },
        );
        if (family._tag !== "Success") throw squashAtomCommandFailure(family);
        const found = family.value.threads.find((thread) => thread.id === threadId);
        return found !== undefined && isFwaiPluginThread(found) ? found.title : null;
      },
      openThread: (threadId) => {
        const ref = scopeThreadRef(environmentId, threadId as ThreadId);
        void readLive().navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(resolveThreadOpenRoute(ref, readThreadShell(ref), false)),
        });
      },
    });
    hostRef.current = host;

    const receive = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow || !isRelayMessage(event.data, token)) return;
      const data = event.data;
      if ("stop" in data) {
        hostRef.current = null;
        host.dispose();
        setStopped(data);
        return;
      }
      // The relay saw the plugin's own activation; the app's focus must still be in this frame.
      const userActivation =
        data.active &&
        document.activeElement === frame &&
        navigator.userActivation?.isActive === true;
      void host.receive(data.message, { userActivation });
    };
    window.addEventListener("message", receive);

    // KV and thread changes come from the app's push streams; reconnects resend a snapshot.
    let kv: FwaiPluginState | null = null;
    const stopKv = appAtomRegistry.subscribe(
      fwaiPlugins.state({ environmentId, input: { pluginId: plugin.id } }),
      (result) => {
        if (!AsyncResult.isSuccess(result) || result.value.kv === null) return;
        const next = result.value;
        host.applyKvChanges(diffFwaiPluginKv(plugin.id, kv, next));
        kv = next;
      },
      { immediate: true },
    );
    let threads: ReadonlyMap<string, FwaiPluginThreadEntry> | null = null;
    const stopThreads = appAtomRegistry.subscribe(
      environmentThreadShells.environmentThreadsAtom(environmentId),
      (shells) => {
        const next = fwaiPluginThreadEntries(shells);
        host.applyThreadChanges(diffFwaiPluginThreads(threads, next));
        threads = next;
      },
      { immediate: true },
    );

    return () => {
      window.removeEventListener("message", receive);
      stopKv();
      stopThreads();
      hostRef.current = null;
      host.dispose();
    };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes the app's theme into the plugin frame
  useEffect(() => {
    hostRef.current?.notifyThemeChanged();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A theme change triggers the push.
  }, [theme]);

  if (stopped !== undefined) {
    return (
      <p className="flex size-full items-center justify-center p-6 text-center text-muted-foreground text-sm">
        {stopped.stop === "unlinked" ? (
          <T>
            <Var>{name}</Var> could not start. Update the environment's server and open it again.
          </T>
        ) : (
          <T>
            <Var>{name}</Var> left its page and was stopped. Open it again to reload it.
          </T>
        )}
      </p>
    );
  }
  if (relay === null && asset._tag === "Success" && asset.mcpAppDocumentProof === undefined) {
    return (
      <p className="flex size-full items-center justify-center p-6 text-center text-muted-foreground text-sm">
        <T>
          <Var>{name}</Var> needs a newer <Var>{APP_BASE_NAME}</Var> server on this environment.
          Update the server to use it.
        </T>
      </p>
    );
  }
  if (relay === null && asset._tag === "Failure") {
    return (
      <p className="flex size-full items-center justify-center p-6 text-muted-foreground text-sm">
        <T>
          Unable to load <Var>{name}</Var>
        </T>
      </p>
    );
  }
  if (relay === null) return null;
  return (
    <iframe
      ref={attachFrame}
      srcDoc={relay}
      title={gt`${{ name }} plugin`}
      // Omitting allow-same-origin keeps the relay and the plugin away from the app's session.
      sandbox={FWAI_PLUGIN_FRAME_SANDBOX}
      referrerPolicy="no-referrer"
      className="block size-full border-0"
      style={{ colorScheme: theme.appearance }}
    />
  );
}
