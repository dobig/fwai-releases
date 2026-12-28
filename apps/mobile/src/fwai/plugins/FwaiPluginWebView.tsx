// fwai: one plugin's view on the phone, a remote view of a plugin the environment runs: nothing is
// downloaded or installed here. The WebView holds the relay (fwaiPluginRelayDocument.ts), which
// frames the signed plugin document; the shared bridge host answers the plugin, with the owner
// confirming every thread write in a native alert, and KV and thread changes arrive by push.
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
import type { FwaiPluginWriteRequest } from "@t3tools/client-runtime/fwai/plugins/host";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, FwaiPluginSummary, ThreadId } from "@t3tools/contracts";
import { BRAND } from "@t3tools/shared/brand";
import { MCP_APP_COLOR_SCHEME_PARAM } from "@t3tools/shared/mcpApp";
import * as Predicate from "effect/Predicate";
import { AsyncResult } from "effect/reactivity";
import { type M, msg, useGT, useMessages } from "gt-react-native";
import { use, useEffect, useRef, useState } from "react";
import { AppState, Platform, View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { useOpenThread } from "../../features/threads/thread-inspector-navigation";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { mobileHtmlRenderTheme } from "../../lib/htmlRenderTheme";
import { useStableCallback } from "../../lib/useStableCallback";
import { uuidv4 } from "../../lib/uuid";
import { webViewDecelerationRate } from "../../lib/webViewDecelerationRate";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useAssetUrlState } from "../../state/assets";
import { appAtomRegistry } from "../../state/atom-registry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentProjects } from "../../state/projects";
import { environmentThreadShells } from "../../state/threads";
import { fwaiPluginLoadAllowed } from "./fwaiPluginNavigation";
import {
  FWAI_PLUGIN_RECEIVE,
  fwaiPluginRelayDocument,
  type FwaiPluginRelayEnvelope,
} from "./fwaiPluginRelayDocument";
import { fwaiPlugins } from "./pluginState";

const QUIET = { reportFailure: false, reportDefect: false } as const;

export type OpenableFwaiPlugin = FwaiPluginSummary & {
  readonly activeRevision: string;
  readonly manifest: NonNullable<FwaiPluginSummary["manifest"]>;
};

async function settle<A>(result: Promise<AsyncResult.AsyncResult<A, unknown>>): Promise<A> {
  const settled = await result;
  if (AsyncResult.isSuccess(settled)) return settled.value;
  if (AsyncResult.isFailure(settled)) throw squashAtomCommandFailure(settled);
  throw new Error("The request did not finish.");
}

const isEnvelope = (data: unknown, secret: string): data is FwaiPluginRelayEnvelope =>
  Predicate.isObject(data) && (data as { readonly secret?: unknown }).secret === secret;

/** The owner reads every word a thread write sends before it goes. */
function confirmPluginWrite(request: FwaiPluginWriteRequest, signal: AbortSignal, m: M) {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) return resolve(false);
    signal.addEventListener("abort", () => resolve(false), { once: true });
    const title =
      request._tag === "threads.create"
        ? m(
            msg`Let ${{ plugin: request.pluginName }} start a thread in ${{ project: request.projectName }}?`,
          )
        : m(
            msg`Let ${{ plugin: request.pluginName }} send a message to ${{ thread: request.threadTitle }}?`,
          );
    Dialog.alert(
      title,
      request.text,
      [
        { text: m(msg("Cancel")), style: "cancel", onPress: () => resolve(false) },
        {
          text:
            request._tag === "threads.create"
              ? m(msg({ context: "verb, starts a thread" })`Start`)
              : m(msg({ context: "verb, sends the message" })`Send`),
          onPress: () => resolve(true),
        },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

export function FwaiPluginWebView(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: OpenableFwaiPlugin;
  readonly name: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const openThread = useOpenThread();
  const activity = use(NativeWorkspaceTabActivityContext);
  const { environmentId, plugin, name } = props;
  const [identity, setIdentity] = useState(() => ({ documentId: uuidv4(), secret: uuidv4() }));
  // The view keeps its first document: a re-minted URL would reload the plugin.
  const [document, setDocument] = useState<{ readonly uri: string; readonly proof: string } | null>(
    null,
  );
  const [stopped, setStopped] = useState<"navigated" | "unlinked" | "blocked" | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [restarted, setRestarted] = useState(false);
  const [crashed, setCrashed] = useState(false);

  const { themeId, themeAppearance, themeVariables, systemColorsActive } =
    useAppearancePreferences();
  const theme = mobileHtmlRenderTheme({
    themeId,
    appearance: themeAppearance,
    variables: themeVariables,
    systemColors: systemColorsActive,
    platform: Platform.OS,
  });
  const asset = useAssetUrlState(environmentId, {
    _tag: "fwai-plugin",
    pluginId: plugin.id,
    contentRevision: plugin.activeRevision,
    mcpAppDocumentId: identity.documentId,
  });
  if (document === null && asset._tag === "Success" && asset.mcpAppDocumentProof !== undefined) {
    const src = new URL(asset.url);
    src.searchParams.set(MCP_APP_COLOR_SCHEME_PARAM, theme.appearance);
    setDocument({ uri: src.toString(), proof: asset.mcpAppDocumentProof });
  }
  const unsupported =
    document === null && asset._tag === "Success" && asset.mcpAppDocumentProof === undefined;

  const hostRef = useRef<FwaiPluginHost | null>(null);
  const live = { theme, plugin, openThread, m, activity };
  const latest = useRef(live);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the bridge host reads the latest theme, plugin and navigation through a ref, and hears of a theme change
  useEffect(() => {
    const previous = latest.current;
    latest.current = live;
    if (previous.theme !== live.theme) hostRef.current?.notifyThemeChanged();
  });

  const attachWebView = useStableCallback((view: WebView<object> | null) => {
    if (view === null) return;
    const call = <A,>(result: Promise<AsyncResult.AsyncResult<A, unknown>>) => settle(result);
    const host = makeFwaiPluginHost({
      plugin: {
        pluginId: plugin.id,
        environmentId,
        name,
        version: plugin.manifest.version,
      },
      platform: "mobile",
      post: (message) =>
        view.injectJavaScript(
          `window.${FWAI_PLUGIN_RECEIVE}&&window.${FWAI_PLUGIN_RECEIVE}(${JSON.stringify(message)});true;`,
        ),
      context: () => ({
        theme: {
          appearance: latest.current.theme.appearance,
          variables: latest.current.theme.variables,
        },
        locale: Intl.DateTimeFormat().resolvedOptions().locale,
      }),
      permissions: () => latest.current.plugin.approvedPermissions,
      isVisible: () =>
        AppState.currentState === "active" && (latest.current.activity?.isActive() ?? true),
      isConfirmDialogActive: () => false,
      confirmWrite: (request, signal) => confirmPluginWrite(request, signal, latest.current.m),
      read: (op) =>
        call(
          runAtomCommand(
            appAtomRegistry,
            fwaiPlugins.bridgeRead,
            { environmentId, input: { pluginId: plugin.id, op } },
            QUIET,
          ),
        ),
      write: (op) =>
        call(
          runAtomCommand(
            appAtomRegistry,
            fwaiPlugins.bridgeWrite,
            { environmentId, input: { pluginId: plugin.id, op } },
            QUIET,
          ),
        ),
      generate: (request) =>
        call(
          runAtomCommand(
            appAtomRegistry,
            fwaiPlugins.bridgeModelGenerate,
            { environmentId, input: { pluginId: plugin.id, ...request } },
            QUIET,
          ),
        ),
      projects: () =>
        appAtomRegistry
          .get(environmentProjects.projectsAtom)
          .filter((project) => project.environmentId === environmentId)
          .map((project) => ({ id: project.id, name: project.title })),
      threadTitle: async (threadId) => {
        const shell = appAtomRegistry.get(
          environmentThreadShells.threadShellAtom(
            scopeThreadRef(environmentId, threadId as ThreadId),
          ),
        );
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
      openThread: (threadId) => latest.current.openThread({ environmentId, threadId }),
    });
    hostRef.current = host;

    // KV and thread changes come from the app's push streams; a reconnect resends a snapshot.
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
      stopKv();
      stopThreads();
      if (hostRef.current === host) hostRef.current = null;
      host.dispose();
    };
  });

  const reload = () => {
    setDocument(null);
    setLoaded(false);
    setStopped(null);
    setIdentity({ documentId: uuidv4(), secret: uuidv4() });
  };
  // A killed content process gets one fresh document; a second loss stays on the error.
  const restart = () => {
    if (restarted) {
      setCrashed(true);
      return;
    }
    setRestarted(true);
    reload();
  };

  const message = (text: string) => (
    <View className="flex-1 items-center justify-center px-8">
      <Text className="text-center text-sm text-foreground-muted">{text}</Text>
    </View>
  );

  if (stopped === "unlinked" || unsupported) {
    return message(
      gt`${{ name }} needs a newer ${{ product: BRAND.productName }} server on this environment. Update the server to use it.`,
    );
  }
  if (stopped !== null) {
    return message(gt`${{ name }} left its page and was stopped. Open it again to reload it.`);
  }
  if (crashed || (document === null && asset._tag === "Failure")) {
    return message(gt`Unable to load ${{ name }}`);
  }

  return (
    <View className="flex-1">
      {document !== null ? (
        <WebView<object>
          key={identity.documentId}
          ref={attachWebView}
          source={{
            html: fwaiPluginRelayDocument({
              src: document.uri,
              secret: identity.secret,
              proof: document.proof,
            }),
          }}
          accessibilityLabel={gt`${{ name }} plugin`}
          style={{ flex: 1, backgroundColor: "transparent" }}
          nestedScrollEnabled
          decelerationRate={webViewDecelerationRate}
          originWhitelist={["*"]}
          onShouldStartLoadWithRequest={(request) =>
            fwaiPluginLoadAllowed(request.url, {
              documentUrl: document.uri,
              frameDomains: latest.current.plugin.approvedCsp?.frameDomains ?? [],
            })
          }
          setSupportMultipleWindows={false}
          onContentProcessDidTerminate={restart}
          onRenderProcessGone={restart}
          onLoadEnd={() => setLoaded(true)}
          onError={() => setCrashed(true)}
          onHttpError={() => setCrashed(true)}
          onMessage={(event: WebViewMessageEvent) => {
            let data: unknown;
            try {
              data = JSON.parse(event.nativeEvent.data);
            } catch {
              return;
            }
            const host = hostRef.current;
            if (host === null || !isEnvelope(data, identity.secret)) return;
            if ("stop" in data) {
              hostRef.current = null;
              host.dispose();
              setStopped(data.stop);
              return;
            }
            void host.receive(data.message, { userActivation: data.active === true });
          }}
        />
      ) : null}
      {!loaded ? (
        <View pointerEvents="none" className="absolute inset-0 items-center justify-center">
          <AppActivityIndicator />
        </View>
      ) : null}
    </View>
  );
}

/** The plugin as `FwaiPluginWebView` takes it, or null while it cannot load. */
export function openableFwaiPlugin(
  plugin: FwaiPluginSummary | undefined,
): OpenableFwaiPlugin | null {
  if (
    plugin === undefined ||
    !plugin.enabled ||
    plugin.activeRevision === null ||
    plugin.manifest === null ||
    plugin.integrityError !== null
  ) {
    return null;
  }
  return { ...plugin, activeRevision: plugin.activeRevision, manifest: plugin.manifest };
}
