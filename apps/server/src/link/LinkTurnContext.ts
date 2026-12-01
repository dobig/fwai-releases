import type { ThreadId } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export interface LinkTurnContextBlock {
  readonly text: string;
  /** Records the block as delivered; call once the provider took the turn. */
  readonly commit: Effect.Effect<void>;
}

export interface LinkTurnContextProvider {
  /**
   * The link block for a thread's next turn (#37), or null when nothing changed since its last
   * one. `fresh` means the provider's history no longer holds earlier blocks.
   */
  readonly forTurn: (input: {
    readonly threadId: ThreadId;
    readonly fresh: boolean;
  }) => Effect.Effect<LinkTurnContextBlock | null>;
}

const none: LinkTurnContextProvider = { forTurn: () => Effect.succeed(null) };

/**
 * RunExecutionService starts turns below the orchestrator, and LinkService needs the
 * orchestrator, so LinkService binds itself here once built. Unbound, turns carry no link block.
 */
export class LinkTurnContext extends Context.Reference<
  LinkTurnContextProvider & {
    readonly bind: (provider: LinkTurnContextProvider) => Effect.Effect<void>;
  }
>("fwai/link/LinkTurnContext", {
  defaultValue: () => ({ ...none, bind: () => Effect.void }),
}) {}

export const layer = Layer.sync(LinkTurnContext, () => {
  let bound = none;
  return {
    // The bound provider opens its own span.
    forTurn: Effect.fnUntraced(function* (input) {
      return yield* bound.forTurn(input);
    }),
    bind: Effect.fn("LinkTurnContext.bind")((provider: LinkTurnContextProvider) =>
      Effect.sync(() => {
        bound = provider;
      }),
    ),
  };
});

type TurnAppContext = NonNullable<ProviderAdapter.ProviderAdapterV2TurnInput["appContext"]>;

/**
 * A provider turn's message and app context carrying the link block (#37). Codex takes the block
 * as additional context. Other adapters ignore appContext, so it leads their prompt; both keep it
 * in history, so it is sent on change only. A slash command must stay first in the prompt, so it
 * waits for the next turn. `commit` runs once the provider took the turn.
 */
export const forProviderTurn = Effect.fnUntraced(function* (
  context: LinkTurnContextProvider,
  input: {
    readonly session: { readonly driver: string };
    readonly run: { readonly threadId: ThreadId };
    readonly nativeThreadHasTurns?: boolean | undefined;
    readonly message: ProviderAdapter.ProviderAdapterV2TurnMessage;
  },
  turnAppContext: TurnAppContext,
) {
  const compact =
    input.message.attachments.length === 0 &&
    input.message.text.trim().toLowerCase() === "/compact";
  const nativeAppContext = input.session.driver === "codex";
  const linkContext =
    compact || (!nativeAppContext && input.message.text.trimStart().startsWith("/"))
      ? null
      : yield* context.forTurn({
          threadId: input.run.threadId,
          fresh: input.nativeThreadHasTurns === false,
        });
  const appContext: TurnAppContext =
    linkContext === null || !nativeAppContext
      ? turnAppContext
      : [...turnAppContext, { key: "fwai_link", text: linkContext.text }];
  const message =
    linkContext === null || nativeAppContext
      ? input.message
      : {
          ...input.message,
          text: `<fwai_link_context>\n${linkContext.text}\n</fwai_link_context>\n\n${input.message.text}`,
        };
  return { message, appContext, commit: linkContext?.commit ?? Effect.void };
});
