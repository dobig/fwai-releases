// fwai: the model a group AI's new thread starts on. The environment picks it when the owner
// does not, and refuses an owner's pick the project cannot run; the add sheets list the same.
import {
  isProviderAvailable,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";

import { resolveProjectSettings } from "./projectSettings.ts";

type Project = Parameters<typeof resolveProjectSettings>[2] & { readonly id: ProjectId | null };

/** Why the project cannot start a new thread on this provider, or null when it can. */
export type ChatBotModelRefusal = "model_provider_disabled" | "model_provider_not_ready";

const providerReady = (provider: ServerProvider) =>
  provider.status === "ready" && isProviderAvailable(provider);

/**
 * Null when `instanceId` can run a new thread in the project: enabled here and in the project,
 * and ready. A provider the environment does not have counts as not enabled.
 */
export function chatBotModelRefusal(
  settings: ServerSettings,
  projectId: ProjectId | null,
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
): ChatBotModelRefusal | null {
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  if (
    provider === undefined ||
    !provider.enabled ||
    !resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)
  ) {
    return "model_provider_disabled";
  }
  return providerReady(provider) ? null : "model_provider_not_ready";
}

/**
 * The model a new bot thread starts on: the project's default, else the environment's default
 * when the project allows its provider, else a ready provider's default (or first visible)
 * model. A project override of null hides the environment's default from the first step, so the
 * second looks at it again.
 */
export function chatBotModelSelection(
  settings: ServerSettings,
  project: Project,
  providers: ReadonlyArray<ServerProvider>,
): ModelSelection | null {
  const projectDefault = resolveProjectSettings(settings, project.id, project).settings
    .defaultModelSelection;
  if (projectDefault !== null) return projectDefault;
  const enabled = (instanceId: ModelSelection["instanceId"]) =>
    resolveProjectProviderInstanceEnabled(settings, project.id, instanceId);
  const global = settings.defaultModelSelection;
  if (global !== null && enabled(global.instanceId)) return global;
  for (const provider of providers) {
    if (!provider.enabled || !providerReady(provider)) continue;
    if (!enabled(provider.instanceId)) continue;
    const hidden = settings.providerModelPreferences?.[provider.instanceId]?.hiddenModels ?? [];
    const visible = provider.models.filter((model) => !hidden.includes(model.slug));
    const model = visible.find((candidate) => candidate.isDefault === true) ?? visible[0];
    if (model !== undefined) return { instanceId: provider.instanceId, model: model.slug };
  }
  return null;
}
