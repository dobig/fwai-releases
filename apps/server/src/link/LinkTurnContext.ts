import type { RunId, ThreadId } from "@t3tools/contracts";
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
  readonly forTurn: (input: TurnContextInput) => Effect.Effect<LinkTurnContextBlock | null>;
}

export interface TurnContextInput {
  readonly threadId: ThreadId;
  readonly fresh: boolean;
  readonly runId?: RunId | undefined;
  /** The turn's working directory, when it has one. */
  readonly cwd?: string | null | undefined;
}

/**
 * Another fwai block a turn carries besides the link block, e.g. cloud sync. `key` names
 * it in Codex's app context; elsewhere it leads the prompt as `<tag>`. Its provider runs before
 * every turn but `/compact`, even when a slash command keeps the block out of the prompt.
 */
export interface TurnContextContribution {
  readonly key: string;
  readonly tag: string;
  readonly provider: LinkTurnContextProvider;
}

const none: LinkTurnContextProvider = { forTurn: () => Effect.succeed(null) };

export interface LinkTurnContextService extends LinkTurnContextProvider {
  readonly bind: (provider: LinkTurnContextProvider) => Effect.Effect<void>;
  readonly contribute: (contribution: TurnContextContribution) => Effect.Effect<void>;
  readonly contributions: () => ReadonlyArray<TurnContextContribution>;
}

/**
 * RunExecutionService starts turns below the orchestrator, and LinkService needs the
 * orchestrator, so LinkService binds itself here once built. Unbound, turns carry no link block.
 */
export class LinkTurnContext extends Context.Reference<LinkTurnContextService>(
  "fwai/link/LinkTurnContext",
  {
    defaultValue: () => ({
      ...none,
      bind: () => Effect.void,
      contribute: () => Effect.void,
      contributions: () => [],
    }),
  },
) {}

export const layer = Layer.sync(LinkTurnContext, (): LinkTurnContextService => {
  let bound = none;
  let contributions: ReadonlyArray<TurnContextContribution> = [];
  return {
    contributions: () => contributions,
    contribute: Effect.fn("LinkTurnContext.contribute")((contribution: TurnContextContribution) =>
      Effect.sync(() => {
        contributions = [
          ...contributions.filter((existing) => existing.key !== contribution.key),
          contribution,
        ];
      }),
    ),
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

type TurnAppContext = NonNullable<ProviderAdapter.ProviderAdapterTurnInput["appContext"]>;

/**
 * A turn's message and app context with the link block (#37) and other fwai blocks: Codex takes
 * them as app context, other adapters ignore it, so they lead the prompt. A slash command must
 * stay first, so its blocks wait. `commit` runs once the provider took the turn.
 */
export const forProviderTurn = Effect.fnUntraced(function* (
  context: LinkTurnContextService,
  input: {
    readonly session: { readonly driver: string };
    readonly run: { readonly id?: RunId; readonly threadId: ThreadId };
    readonly nativeThreadHasTurns?: boolean | undefined;
    readonly runtimePolicy?: { readonly cwd?: string | null | undefined } | undefined;
    readonly message: ProviderAdapter.ProviderAdapterTurnMessage;
  },
  turnAppContext: TurnAppContext,
) {
  const compact =
    input.message.attachments.length === 0 &&
    input.message.text.trim().toLowerCase() === "/compact";
  const nativeAppContext = input.session.driver === "codex";
  const withheld = compact || (!nativeAppContext && input.message.text.trimStart().startsWith("/"));
  const turn: TurnContextInput = {
    threadId: input.run.threadId,
    fresh: input.nativeThreadHasTurns === false,
    runId: input.run.id,
    cwd: input.runtimePolicy?.cwd,
  };
  const blocks: Array<{ readonly key: string; readonly tag: string } & LinkTurnContextBlock> = [];
  if (!compact) {
    for (const contribution of context.contributions()) {
      const block = yield* contribution.provider.forTurn(turn);
      if (block !== null && !withheld) blocks.push({ ...contribution, ...block });
    }
  }
  const linkContext = withheld
    ? null
    : yield* context.forTurn({ threadId: turn.threadId, fresh: turn.fresh });
  if (linkContext !== null) {
    blocks.push({ key: "fwai_link", tag: "fwai_link_context", ...linkContext });
  }
  const appContext: TurnAppContext =
    blocks.length === 0 || !nativeAppContext
      ? turnAppContext
      : [...turnAppContext, ...blocks.map((block) => ({ key: block.key, text: block.text }))];
  const message =
    blocks.length === 0 || nativeAppContext
      ? input.message
      : {
          ...input.message,
          text: `${blocks
            .map((block) => `<${block.tag}>\n${block.text}\n</${block.tag}>\n\n`)
            .join("")}${input.message.text}`,
        };
  return {
    message,
    appContext,
    commit: Effect.forEach(blocks, (block) => block.commit, { discard: true }),
  };
});
