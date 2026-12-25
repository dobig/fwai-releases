// fwai: a group AI's model for its owner: picked when adding it on a new thread, changed in its
// settings and shown in the group's details. The thread model sheet itself, listing only
// providers a new thread in the project can start on, without its runtime row (the AI's grant
// sets its mode).
import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { chatCanEditBot } from "@t3tools/client-runtime/state/chat";
import {
  fwaiChatBotModelChoice,
  fwaiChatBotModelLabel,
  fwaiChatBotModelPickSupported,
  fwaiChatBotPickerRows,
} from "@t3tools/client-runtime/state/fwaiChatBotModel";
import {
  type ChatBot,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderOptionSelection,
  type ThreadId,
} from "@t3tools/contracts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { Atom } from "effect/reactivity";

import { ThreadSettingsPickerScreen } from "../../features/threads/ThreadSettingsSheet";
import {
  buildModelOptions,
  groupByProvider,
  withStoredThreadModelOptions,
} from "../../lib/modelOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import { chatBotsState } from "../../state/chat";
import { useEnvironmentServerConfig } from "../../state/entities";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { withRememberedModelOptions } from "../../state/use-model-option-memory";

/** The add sheet's pick, by the sheet's route key, while it is open. */
const newThreadPickAtom = Atom.family((_routeKey: string) =>
  Atom.make<ModelSelection | null>(null),
);

export type ChatBotModelPickerParams =
  | {
      readonly kind: "new";
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId | null;
      /** The add sheet's route key. */
      readonly pickKey: string;
    }
  | { readonly kind: "thread"; readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

function useModelChoice(
  environmentId: EnvironmentId,
  projectId: ProjectId | null,
  pick: ModelSelection | null,
) {
  const config = useEnvironmentServerConfig(environmentId);
  const settings = config?.settings ?? DEFAULT_SERVER_SETTINGS;
  const choice = fwaiChatBotModelChoice({
    settings,
    providers: config?.providers ?? [],
    projectId,
    pick,
  });
  return { config, choice };
}

/**
 * The sheet's rows and marked model for `selection`. The sheet relists every provider when its
 * marked model is not among the rows, so it gets one only when a row is that model.
 */
function pickerRows(
  model: ReturnType<typeof useModelChoice>,
  projectId: ProjectId | null,
  selection: ModelSelection | null,
) {
  const { rows, marked } = fwaiChatBotPickerRows(
    model.choice,
    selection,
    buildModelOptions(model.config, selection, undefined, projectId, true),
  );
  return { providerGroups: groupByProvider(rows), selectedModel: marked?.selection ?? null };
}

/**
 * The model a new bot thread starts on, for the add sheet: the owner's pick while the project
 * can run it, else what the environment picks. Nothing on a server that picks only by itself.
 */
export function useChatBotNewThreadModel(
  routeKey: string,
  environmentId: EnvironmentId,
  projectId: ProjectId | null,
) {
  const supported = fwaiChatBotModelPickSupported(
    useAtomValue(chatBotsState.stateAtom(environmentId)),
  );
  const pick = useAtomValue(newThreadPickAtom(routeKey));
  const { config, choice } = useModelChoice(environmentId, projectId, pick);
  const selection = supported ? choice.selection : null;
  return {
    selection,
    label: selection === null ? null : fwaiChatBotModelLabel(config?.providers ?? [], selection),
    explicit: supported ? choice.explicit : null,
  };
}

/**
 * The bot's thread here, for its owner on a server that keeps every request on its model: the
 * settings sheet changes its model.
 */
export function useChatBotModelThread(bot: ChatBot, selfId: string | null) {
  const owner = chatCanEditBot(bot, selfId) && bot.status !== "removed";
  const supported = fwaiChatBotModelPickSupported(
    useAtomValue(chatBotsState.stateAtom(bot.environmentId)),
  );
  const thread = useAtomValue(
    environmentThreadShells.threadShellAtom({
      environmentId: bot.environmentId,
      threadId: bot.threadId,
    }),
  );
  return owner && supported ? thread : null;
}

/** What the bot runs on, for its owner only: others have no way into its environment. */
export function useChatBotModelLabel(bot: ChatBot, selfId: string | null): string | null {
  const thread = useChatBotModelThread(bot, selfId);
  const config = useEnvironmentServerConfig(bot.environmentId);
  return thread === null
    ? null
    : fwaiChatBotModelLabel(config?.providers ?? [], thread.modelSelection);
}

function NewThreadModelPicker(props: Extract<ChatBotModelPickerParams, { kind: "new" }>) {
  const navigation = useNavigation();
  const pickAtom = newThreadPickAtom(props.pickKey);
  const pick = useAtomValue(pickAtom);
  const model = useModelChoice(props.environmentId, props.projectId, pick);
  const { providerGroups, selectedModel: selection } = pickerRows(
    model,
    props.projectId,
    model.choice.selection,
  );
  const setPick = (next: ModelSelection) => appAtomRegistry.set(pickAtom, next);
  return (
    <ThreadSettingsPickerScreen
      environmentId={props.environmentId}
      projectId={props.projectId}
      cwd={null}
      providerGroups={providerGroups}
      selectedModel={selection}
      prompt=""
      onPromptChange={() => {}}
      onSelectModel={(option) => setPick(option.selection)}
      restoreSelection={withRememberedModelOptions}
      onUpdateOptionSelections={(options: ReadonlyArray<ProviderOptionSelection>) => {
        if (selection !== null) setPick({ ...selection, options });
      }}
      runtimeMode={model.config?.settings.defaultRuntimeMode ?? "full-access"}
      onUpdateRuntimeMode={() => {}}
      fwaiHideRuntimeMode
      onClose={() => navigation.goBack()}
    />
  );
}

/** Saved on the bot's thread at once, on any provider: its next group request runs on it. */
function saveThreadModel(
  ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  modelSelection: ModelSelection,
) {
  void runAtomCommand(
    appAtomRegistry,
    threadEnvironment.setModelSelection,
    { environmentId: ref.environmentId, input: { threadId: ref.threadId, modelSelection } },
    { label: "change group AI model", reportFailure: true, reportDefect: true },
  );
}

function ThreadModelPicker(props: Extract<ChatBotModelPickerParams, { kind: "thread" }>) {
  const navigation = useNavigation();
  const ref = { environmentId: props.environmentId, threadId: props.threadId };
  const thread = useAtomValue(environmentThreadShells.threadShellAtom(ref));
  const model = useModelChoice(props.environmentId, thread?.projectId ?? null, null);
  if (thread === null) return null;
  const { providerGroups, selectedModel: selection } = pickerRows(
    model,
    thread.projectId,
    thread.modelSelection,
  );
  return (
    <ThreadSettingsPickerScreen
      environmentId={props.environmentId}
      projectId={thread.projectId}
      cwd={null}
      providerGroups={providerGroups}
      selectedModel={selection}
      prompt=""
      onPromptChange={() => {}}
      onSelectModel={(option) =>
        saveThreadModel(ref, withStoredThreadModelOptions(option, thread.modelSelection))
      }
      restoreSelection={withRememberedModelOptions}
      onUpdateOptionSelections={(options: ReadonlyArray<ProviderOptionSelection>) => {
        if (selection !== null) saveThreadModel(ref, { ...selection, options });
      }}
      runtimeMode={thread.runtimeMode}
      onUpdateRuntimeMode={() => {}}
      fwaiHideRuntimeMode
      onClose={() => navigation.goBack()}
    />
  );
}

/** `ChatBotModelPicker`: a new bot thread's model, or a bot thread's own. */
export function ChatBotModelPickerSheet(props: StaticScreenProps<ChatBotModelPickerParams>) {
  const params = props.route.params;
  return params.kind === "new" ? (
    <NewThreadModelPicker {...params} />
  ) : (
    <ThreadModelPicker {...params} />
  );
}
