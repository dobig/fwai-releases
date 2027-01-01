// fwai: Codex's `PreToolUse` hook for the agent window, which stops its third lookup. It goes into
// that thread's own config, so no other thread has it, and Codex is told to trust this one hook by
// its hash; the user's config.toml, their hooks and what they trust stay as they are. When any of
// it fails the thread starts without the hook and the 30-second reminder is what is left.
import { FWAI_MCP_SERVER_NAME, agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type * as CodexClient from "effect-codex-app-server/client";

import { jobsLive } from "../../../personalAgent/jobs/jobsLive.ts";
import { lookupHookSet } from "../../../personalAgent/jobs/lookupGuard.ts";
import { isAgentWindowThreadId } from "../../../personalAgent/personalAgentPolicy.ts";

export type CodexRawClient = Pick<CodexClient.CodexAppServerClient["Service"]["raw"], "request">;

/** A start waits up to ten seconds for the hash, so a Codex that gives none is left alone a while. */
const TRUST_RETRY_MS = 60_000;

const HOOK = {
  matcher: "*",
  hooks: [
    {
      type: "mcp_tool",
      server: FWAI_MCP_SERVER_NAME,
      tool: agentMcpToolName("fwai_lookup_gate"),
      input: {
        tool_name: "${tool_name}",
        tool_input: "${tool_input}",
        tool_use_id: "${tool_use_id}",
        session_id: "${session_id}",
        cwd: "${cwd}",
      },
      timeout: 5,
    },
  ],
} as const;

const Hooks = Schema.Record(Schema.String, Schema.Json);
const ConfigRead = Schema.Struct({
  layers: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        name: Schema.Struct({ type: Schema.String }),
        config: Schema.NullOr(Schema.Struct({ hooks: Schema.optional(Schema.NullOr(Hooks)) })),
      }),
    ),
  ),
});
const HooksList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      hooks: Schema.Array(
        Schema.Struct({
          key: Schema.String,
          currentHash: Schema.String,
          source: Schema.String,
          tool: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
  ),
});
const Started = Schema.Struct({ thread: Schema.Struct({ id: Schema.String }) });

const listOf = (value: Schema.Json | undefined): ReadonlyArray<Schema.Json> =>
  Array.isArray(value) ? value : [];
const recordOf = (value: Schema.Json | undefined): Readonly<Record<string, Schema.Json>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, Schema.Json>>)
    : {};

/** Built once per app-server: its hook's key and hash are read from it the first time. */
export const makeCodexLookupHook = Effect.fnUntraced(function* (raw: CodexRawClient) {
  const ask = <A, I>(schema: Schema.Codec<A, I>, method: string, params: unknown) =>
    raw.request(method, params).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)));

  /** Hooks given at launch (`-c hooks…`) share the layer of a thread's config, which replaces them. */
  const launchHooks = Effect.fnUntraced(function* (cwd: string | null | undefined) {
    const { layers } = yield* ask(ConfigRead, "config/read", {
      includeLayers: true,
      ...(cwd == null ? {} : { cwd }),
    });
    return layers?.find((layer) => layer.name.type === "sessionFlags")?.config?.hooks ?? {};
  });

  const withHook = (launch: Readonly<Record<string, Schema.Json>>, trusted?: TrustedHook) => ({
    ...launch,
    PreToolUse: [...listOf(launch.PreToolUse), HOOK],
    ...(trusted === undefined
      ? {}
      : { state: { ...recordOf(launch.state), [trusted.key]: { trusted_hash: trusted.hash } } }),
  });

  /** A throwaway thread shows how Codex names and hashes the hook. */
  const readTrust = Effect.gen(function* () {
    const hooks = withHook(yield* launchHooks(undefined));
    const { thread } = yield* ask(Started, "thread/start", { ephemeral: true, config: { hooks } });
    const { data } = yield* ask(HooksList, "hooks/list", { threadId: thread.id }).pipe(
      Effect.ensuring(
        raw.request("thread/unsubscribe", { threadId: thread.id }).pipe(Effect.ignore),
      ),
    );
    const own = data
      .flatMap((entry) => entry.hooks)
      .find((hook) => hook.source === "sessionFlags" && hook.tool === HOOK.hooks[0].tool);
    return own === undefined ? null : ({ key: own.key, hash: own.currentHash } as TrustedHook);
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.catchCause((cause) =>
      Effect.logWarning("Codex gave no hash for the agent window's hook", { cause }).pipe(
        Effect.as(null),
      ),
    ),
  );

  /** Kept once known. After a failure it is asked again, but not by every start in a row. */
  let known: TrustedHook | null = null;
  let retryAt = 0;
  const one = yield* Semaphore.make(1);
  const trust = Effect.gen(function* () {
    if (known !== null || (yield* Clock.currentTimeMillis) < retryAt) return known;
    known = yield* readTrust;
    if (known === null) retryAt = (yield* Clock.currentTimeMillis) + TRUST_RETRY_MS;
    return known;
  }).pipe(one.withPermits(1));

  return Effect.fn("FwaiCodexAdapter.lookupHook")(
    function* (threadId: string | null | undefined, cwd: string | null | undefined) {
      if (threadId == null || !jobsLive() || !isAgentWindowThreadId(threadId)) return {};
      const trusted = yield* trust;
      if (trusted === null) return {};
      const hooks = withHook(yield* launchHooks(cwd), trusted);
      // Before the thread connects to fwai's server, which then lists the tool the hook calls.
      lookupHookSet(threadId);
      return { hooks: hooks as Schema.Json };
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("the agent window runs without its lookup hook", { cause }).pipe(
        Effect.as({}),
      ),
    ),
  );
});

interface TrustedHook {
  readonly key: string;
  readonly hash: string;
}
