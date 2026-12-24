// fwai: the model of a group AI as its owner's clients pick and show it. A new bot thread starts
// on the owner's pick when the project can run it, else on what the environment picks; a live
// bot's thread takes a pick at once, so its next group request runs on it.
import type {
  FwaiChatBotsState,
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ServerProvider,
  ServerSettings,
} from "@t3tools/contracts";
import { chatBotModelRefusal, chatBotModelSelection } from "@t3tools/shared/fwaiChatBotModel";
import { formatModelSlugName, readCustomModelEntries } from "@t3tools/shared/model";

import { resolveModelShortName } from "../providerClients.ts";
import type { EnvironmentThreadShell } from "./models.ts";

/**
 * Whether a thread's composer pick waits for a sent message instead of being saved now: one on
 * another provider does, since it replaces the live session, except on a live group AI's thread,
 * whose group requests run on what it saves and where nobody sends a message to apply it.
 */
export function fwaiPickWaitsForMessage(
  pick: Pick<ModelSelection, "instanceId">,
  thread: Pick<EnvironmentThreadShell, "modelSelection" | "fwaiGroupBot"> | null | undefined,
): boolean {
  if (thread == null) return true;
  return pick.instanceId !== thread.modelSelection.instanceId && thread.fwaiGroupBot !== "live";
}

/** Whether the environment takes and keeps the owner's model for its group AIs. */
export function fwaiChatBotModelPickSupported(state: FwaiChatBotsState | null): boolean {
  return state?.modelPick === true;
}

export interface FwaiChatBotModelChoice {
  /** What the environment would pick; null when nothing can run there. */
  readonly automatic: ModelSelection | null;
  /** The owner's pick while the project can run it, else `automatic`. */
  readonly selection: ModelSelection | null;
  /** Sent with the bind: the owner's pick, only while the project can run it. */
  readonly explicit: ModelSelection | null;
  /** Providers a new thread in the project can start on. */
  readonly runnable: (instanceId: ProviderInstanceId) => boolean;
}

/** Whether the environment lists `selection`'s model: in its provider's catalog, or custom. */
function modelListed(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
): boolean {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  if (
    provider?.models.some(
      (model) => model.slug === selection.model || model.aliases?.includes(selection.model),
    )
  ) {
    return true;
  }
  const config = settings.providerInstances[selection.instanceId]?.config as
    | { readonly customModels?: unknown }
    | undefined;
  return readCustomModelEntries(config?.customModels).some(
    (entry) => entry.slug === selection.model,
  );
}

/**
 * The model for a new bot thread in `projectId` (null: a project made on adding it). A pick the
 * environment or project cannot run any more, or whose model the environment does not list,
 * falls back to the automatic one.
 */
export function fwaiChatBotModelChoice(input: {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly pick: ModelSelection | null;
}): FwaiChatBotModelChoice {
  const runnable = (instanceId: ProviderInstanceId) =>
    chatBotModelRefusal(input.settings, input.projectId, input.providers, instanceId) === null;
  const automatic = chatBotModelSelection(input.settings, { id: input.projectId }, input.providers);
  const explicit =
    input.pick !== null &&
    runnable(input.pick.instanceId) &&
    modelListed(input.settings, input.providers, input.pick)
      ? input.pick
      : null;
  return { automatic, selection: explicit ?? automatic, explicit, runnable };
}

/**
 * The rows a picker lists and the one it marks: only runnable providers, hidden models only
 * when marked, and nothing marked when `selection` sits on a provider the project cannot run.
 */
export function fwaiChatBotPickerRows<
  Row extends {
    readonly slug: string;
    readonly isHidden?: boolean;
    readonly selection: ModelSelection;
  },
>(
  choice: Pick<FwaiChatBotModelChoice, "runnable">,
  selection: ModelSelection | null,
  rows: ReadonlyArray<Row>,
): { readonly rows: ReadonlyArray<Row>; readonly marked: Row | null } {
  const marked =
    selection === null || !choice.runnable(selection.instanceId)
      ? null
      : (rows.find(
          (row) =>
            row.selection.instanceId === selection.instanceId &&
            (row.selection.model === selection.model || row.slug === selection.model),
        ) ?? null);
  return {
    rows: rows.filter(
      (row) =>
        choice.runnable(row.selection.instanceId) && (row.isHidden !== true || row === marked),
    ),
    marked,
  };
}

/**
 * The tab and model a picker opens on: `selection`'s while its provider is runnable, else the
 * first runnable provider's tab with nothing marked. Null when nothing is runnable.
 */
export function fwaiChatBotPickerTab(
  choice: Pick<FwaiChatBotModelChoice, "runnable">,
  selection: ModelSelection,
  runnableInstanceIds: ReadonlyArray<ProviderInstanceId>,
): { readonly instanceId: ProviderInstanceId; readonly model: string } | null {
  if (choice.runnable(selection.instanceId)) {
    return { instanceId: selection.instanceId, model: selection.model };
  }
  const first = runnableInstanceIds[0];
  return first === undefined ? null : { instanceId: first, model: "" };
}

/** How a model reads in a row: its short name, or its slug made readable when unlisted. */
export function fwaiChatBotModelLabel(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
): string {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  const model = provider?.models.find((candidate) => candidate.slug === selection.model);
  if (model === undefined) return formatModelSlugName(selection.model);
  return resolveModelShortName(model, provider?.driver) ?? model.name;
}
