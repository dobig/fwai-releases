// fwai: a group AI's model for its owner: picked when adding it on a new thread, changed in its
// settings and shown in the group's details. The composer's own picker, listing only providers
// a new thread in the project can start on.
import { useAtomValue } from "@effect/atom-react";
import { CHAT_BOT_COPY, chatCanEditBot } from "@t3tools/client-runtime/state/chat";
import {
  fwaiChatBotModelChoice,
  fwaiChatBotModelLabel,
  fwaiChatBotModelPickSupported,
  fwaiChatBotPickerTab,
} from "@t3tools/client-runtime/state/fwaiChatBotModel";
import type { ChatBot, EnvironmentId, ModelSelection, ProjectId } from "@t3tools/contracts";
import { pickModelSelection } from "@t3tools/shared/model";
import { useMessages } from "gt-react";

import { ProviderModelPicker } from "~/components/chat/ProviderModelPicker";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "~/components/settings/settingsLayout";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { providerInstanceEntriesFor } from "~/providerInstances";
import { chatBotsState } from "~/state/chat";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "~/state/server";
import { environmentThreadShells, threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

function useModelChoice(
  environmentId: EnvironmentId,
  projectId: ProjectId | null,
  pick: ModelSelection | null,
) {
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const choice = fwaiChatBotModelChoice({ settings, providers, projectId, pick });
  const entries = providerInstanceEntriesFor(providers, settings, projectId).filter((entry) =>
    choice.runnable(entry.instanceId),
  );
  return { settings, providers, choice, entries };
}

/**
 * The picker itself, for a selection on `environmentId`'s runnable providers. One on a provider
 * the project cannot run opens on a runnable tab, its button still naming it; with nothing
 * runnable it only names it.
 */
function ModelPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly selection: ModelSelection;
  readonly model: ReturnType<typeof useModelChoice>;
  readonly disabled?: boolean;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly onChange: (selection: ModelSelection) => void;
}) {
  const m = useMessages();
  const { selection, model } = props;
  const tab = fwaiChatBotPickerTab(
    model.choice,
    selection,
    model.entries.map((entry) => entry.instanceId),
  );
  const elsewhere = tab === null || tab.instanceId !== selection.instanceId;
  const disabled = tab === null || props.disabled === true;
  return (
    <ProviderModelPicker
      environmentId={props.environmentId}
      activeInstanceId={tab?.instanceId ?? selection.instanceId}
      model={tab?.model ?? selection.model}
      lockedProvider={null}
      instanceEntries={model.entries}
      modelOptionsByInstance={getCustomModelOptionsByInstance(
        model.settings,
        model.providers,
        selection.instanceId,
        selection.model,
      )}
      isComposerOwned={false}
      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
      triggerAriaLabel={m(CHAT_BOT_COPY.model)}
      popupAlign="start"
      {...(elsewhere ? { triggerLabel: fwaiChatBotModelLabel(model.providers, selection) } : {})}
      disabled={disabled}
      {...(props.open === undefined ? {} : { open: props.open && !disabled })}
      {...(props.onOpenChange === undefined ? {} : { onOpenChange: props.onOpenChange })}
      onInstanceModelChange={(instanceId, slug) =>
        props.onChange(pickModelSelection(selection, instanceId, slug))
      }
    />
  );
}

/**
 * The model a new bot thread starts on, for the add dialog: the owner's pick while the project
 * can run it, else what the environment picks. Nothing on a server that picks only by itself.
 */
export function useChatBotNewThreadModel(
  environmentId: EnvironmentId,
  projectId: ProjectId | null,
  pick: ModelSelection | null,
) {
  const supported = fwaiChatBotModelPickSupported(
    useAtomValue(chatBotsState.stateAtom(environmentId)),
  );
  const model = useModelChoice(environmentId, projectId, pick);
  return { supported, model, explicit: supported ? model.choice.explicit : null };
}

export function ChatBotNewThreadModelField(props: {
  readonly environmentId: EnvironmentId;
  readonly state: ReturnType<typeof useChatBotNewThreadModel>;
  readonly disabled: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onPick: (selection: ModelSelection) => void;
}) {
  const selection = props.state.model.choice.selection;
  if (!props.state.supported || selection === null) return null;
  return (
    <span className="mt-2 flex" data-chat-add-bot-model="">
      <ModelPicker
        environmentId={props.environmentId}
        selection={selection}
        model={props.state.model}
        disabled={props.disabled}
        open={props.open}
        onOpenChange={props.onOpenChange}
        onChange={props.onPick}
      />
    </span>
  );
}

/** The bot's thread here, for its owner on a server that keeps every request on its model. */
function useOwnBotThread(bot: ChatBot, selfId: string | null) {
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
  const thread = useOwnBotThread(bot, selfId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(bot.environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  return thread === null ? null : fwaiChatBotModelLabel(providers, thread.modelSelection);
}

/** The settings row: its owner moves the bot's thread to another model, the next request on. */
export function BotModelSetting(props: {
  readonly bot: ChatBot;
  readonly selfId: string | null;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const m = useMessages();
  const thread = useOwnBotThread(props.bot, props.selfId);
  const model = useModelChoice(props.bot.environmentId, thread?.projectId ?? null, null);
  const setModelSelection = useOrchestrationCommand(threadEnvironment.setModelSelection, {
    label: "change group AI model",
  });
  if (thread === null) return null;
  return (
    <div className="flex flex-col gap-1.5" data-chat-bot-model="">
      <span className="text-xs font-medium text-muted-foreground">{m(CHAT_BOT_COPY.model)}</span>
      <span className="flex">
        <ModelPicker
          environmentId={props.bot.environmentId}
          selection={thread.modelSelection}
          model={model}
          open={props.open}
          onOpenChange={props.onOpenChange}
          onChange={(modelSelection) =>
            void setModelSelection({
              environmentId: props.bot.environmentId,
              input: { threadId: thread.id, modelSelection },
            })
          }
        />
      </span>
    </div>
  );
}
