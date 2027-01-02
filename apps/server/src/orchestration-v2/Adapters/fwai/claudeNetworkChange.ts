// fwai: whether an idle Claude session may be reopened after a VPN or Wi-Fi change
// (pingdotgg/t3code#62515). ClaudeAdapter only calls in here (`// fwai:` hooks).
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";

/** Turns whose background subagent reported while no request has carried that yet. */
const owesSubagentWake = new WeakSet<object>();

/** A background subagent reported during this turn: Claude wakes up for it. */
export const subagentReported = (turn: object) => {
  owesSubagentWake.add(turn);
};

/** A root request with tool results carries every report of this turn so far. */
export const noteRequest = (
  turn: object,
  message: SDKMessage,
  toolResults: (message: SDKMessage) => ReadonlyArray<unknown>,
) => {
  if (message.type !== "user" || message.parent_tool_use_id != null) return;
  if (toolResults(message).length > 0) owesSubagentWake.delete(turn);
};

export const releaseOnNetworkChange = Effect.fn("ClaudeAdapter.releaseOnNetworkChange")(
  function* <E>(input: {
    readonly live: Effect.Effect<{
      readonly nativeThreadId: string;
      readonly lastTurn: object | null;
    } | null>;
    readonly owedWakeTasks: (nativeThreadId: string) => Effect.Effect<ReadonlyArray<unknown>, E>;
    readonly continuations: Effect.Effect<ReadonlyMap<string, { readonly retired: unknown }>>;
  }) {
    const live = yield* input.live;
    if (live?.lastTurn != null && owesSubagentWake.has(live.lastTurn)) return false;
    if (live && (yield* input.owedWakeTasks(live.nativeThreadId)).length > 0) return false;
    // From waking up to its first answer, only the turn it asked for shows that Claude works.
    const requested = yield* input.continuations;
    return Array.from(requested.values()).every(({ retired }) => retired !== null);
  },
  Effect.catchCause(() => Effect.succeed(false)),
);
