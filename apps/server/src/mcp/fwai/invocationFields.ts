// fwai: what fwai adds to each `/mcp` request's invocation scope: the calling run, whether
// Labs → Plugins is on, which `fwai_plugins`' listing follows per request, and which of the two
// plugin tools the caller is offered, and whether it is the personal agent's window.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as FwaiPluginService from "../../fwai/plugins/FwaiPluginService.ts";
import * as JobService from "../../personalAgent/jobs/JobService.ts";
import { jobsLive } from "../../personalAgent/jobs/jobsLive.ts";
import { hasLookupHook } from "../../personalAgent/jobs/lookupGuard.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import type { McpInvocationScope } from "../McpInvocationContext.ts";
import { callerLookup, callerRunFields, type FwaiCallerRun } from "./callerRun.ts";

/** `fwai_plugin_query` and `fwai_plugin_call`: offered to this request's caller. */
export interface FwaiPluginToolsOffer {
  readonly query: boolean;
  readonly call: boolean;
}

const NONE: FwaiPluginToolsOffer = { query: false, call: false };

export const invocationLookup = Effect.gen(function* () {
  return {
    caller: yield* callerLookup,
    settings: yield* ServerSettings.ServerSettingsService,
    plugins: yield* Effect.serviceOption(FwaiPluginService.FwaiPluginService),
    agents: yield* Effect.serviceOption(PersonalAgentService.PersonalAgentService),
    jobs: yield* Effect.serviceOption(JobService.JobService),
  };
});

type InvocationLookup = Effect.Success<typeof invocationLookup>;

/**
 * The owner's own thread run, with no group chat, colleague's request or fencing link in it, sees
 * a plugin tool while at least one usable tool of its kind exists. Outside clients have no thread,
 * so never see them; delegated tasks and scheduled runs do. Counts are in memory: no query.
 */
export const pluginToolsOffer = (
  lookup: Pick<InvocationLookup, "plugins" | "agents">,
  scope: Pick<McpInvocationScope, "thread">,
  run: FwaiCallerRun | undefined,
  pluginsOn: boolean,
): Effect.Effect<FwaiPluginToolsOffer> => {
  const thread = scope.thread;
  if (!pluginsOn || thread === undefined || Option.isNone(lookup.plugins)) {
    return Effect.succeed(NONE);
  }
  if (
    run?.actingAccountId !== undefined ||
    run?.originBotDeliveryId !== undefined ||
    run?.fencedLink === true ||
    (Option.isSome(lookup.agents) && lookup.agents.value.isRequestThread(thread.threadId))
  ) {
    return Effect.succeed(NONE);
  }
  return Effect.map(lookup.plugins.value.toolCatalog, ({ counts }) => ({
    query: counts.query > 0,
    call: counts.call > 0,
  }));
};

export const invocationFields = Effect.fn("FwaiMcp.invocationFields")(function* (
  lookup: InvocationLookup,
  scope: Pick<McpInvocationScope, "thread" | "issuedAt">,
) {
  const run = yield* callerRunFields(lookup.caller, scope);
  const fwaiPlugins = yield* lookup.settings.getSettings.pipe(
    Effect.map((settings) => settings.fwaiPluginsEnabled),
    Effect.orElseSucceed(() => false),
  );
  const fwaiPluginTools = yield* pluginToolsOffer(lookup, scope, run.fwaiRun, fwaiPlugins);
  const window = Option.isNone(lookup.agents) ? null : yield* lookup.agents.value.currentWindow;
  const fwaiAgentWindow = window !== null && window === scope.thread?.threadId;
  const threadId = scope.thread?.threadId;
  const fwaiJobOwner =
    jobsLive() &&
    threadId !== undefined &&
    Option.isSome(lookup.jobs) &&
    lookup.jobs.value.isOwner(threadId);
  const fwaiLookupGate = fwaiAgentWindow && hasLookupHook(threadId);
  return { ...run, fwaiAgentWindow, fwaiJobOwner, fwaiLookupGate, fwaiPlugins, fwaiPluginTools };
});
