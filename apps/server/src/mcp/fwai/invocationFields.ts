// fwai: what fwai adds to each `/mcp` request's invocation scope: the calling run, and whether
// Labs → Plugins is on, which `fwai_plugins`' listing follows per request.
import * as Effect from "effect/Effect";

import * as ServerSettings from "../../serverSettings.ts";
import type { McpInvocationScope } from "../McpInvocationContext.ts";
import { callerLookup, callerRunFields } from "./callerRun.ts";

export const invocationLookup = Effect.gen(function* () {
  return {
    caller: yield* callerLookup,
    settings: yield* ServerSettings.ServerSettingsService,
  };
});

type InvocationLookup = Effect.Success<typeof invocationLookup>;

export const invocationFields = (
  lookup: InvocationLookup,
  scope: Pick<McpInvocationScope, "thread" | "issuedAt">,
) =>
  Effect.zipWith(
    callerRunFields(lookup.caller, scope),
    lookup.settings.getSettings.pipe(
      Effect.map((settings) => settings.fwaiPluginsEnabled),
      Effect.orElseSucceed(() => false),
    ),
    (run, fwaiPlugins) => ({ ...run, fwaiPlugins }),
  );
