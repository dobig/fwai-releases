import type {
  AuthAccountPrincipal,
  AuthSessionId,
  EnvironmentAuthorizationError,
  OrchestrationV2ShellStreamItem,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Stream from "effect/Stream";

import * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import * as ThreadAccessPolicy from "../../threadShare/ThreadAccessPolicy.ts";
import { refuseGroupBotGuestShare } from "../chatBotGuestShare.ts";
import { refuseClosedFeatureRpc } from "../fwaiFeatureGate.ts";
import { refusePeerLinkRpc } from "../peerLinksOff.ts";
import { refuseSecretProviderRpc } from "../secretProvidersOff.ts";

/** A connection's per-call check after its scope check: a shared thread's access policy (#20). */
export class FwaiCallAuthorization extends Context.Service<
  FwaiCallAuthorization,
  {
    /** The connection's account, the author it stamps on messages. */
    readonly principal: AuthAccountPrincipal | undefined;
    /** The connection's session, stamped on the runs its messages start (client actions). */
    readonly sessionId?: AuthSessionId | undefined;
    /** The mode a collaborator's run on this thread may not exceed. */
    readonly runCeiling: (threadId: ThreadId) => Effect.Effect<RuntimeMode | null>;
    /** A collaborator sees only the threads and projects shared with them. */
    readonly filterShell: <E, R>(
      shell: Stream.Stream<OrchestrationV2ShellStreamItem, E, R>,
    ) => Stream.Stream<OrchestrationV2ShellStreamItem, E, R>;
    readonly authorize: (
      method: string,
      payload: unknown,
    ) => Effect.Effect<void, EnvironmentAuthorizationError>;
  }
>()("t3/fwai/ws/FwaiCallAuthorization") {}

/** Runs the connection's FwaiCallAuthorization, if one is provided, before `effect`. */
export const guard = <A, E, R>(effect: Effect.Effect<A, E, R>, method: string, payload: unknown) =>
  Effect.serviceOption(FwaiCallAuthorization).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => effect,
        onSome: (authorization) => Effect.andThen(authorization.authorize(method, payload), effect),
      }),
    ),
  );

/**
 * Gives `effect`, the connection's RpcServer, the session's FwaiCallAuthorization: upstream's peer
 * link and secret provider RPCs and closed phased features' RPCs are refused, then a shared
 * thread's access policy applies.
 */
export const provide =
  (principal: AuthAccountPrincipal | undefined, sessionId?: AuthSessionId) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(
      Effect.all([
        ThreadAccessPolicy.ThreadAccessPolicy,
        Effect.serviceOption(ChatBotStore.ChatBotStore),
      ]),
      ([policy, chatBots]) =>
        Effect.provideService(effect, FwaiCallAuthorization, {
          principal,
          sessionId,
          runCeiling: (threadId) => policy.runCeiling(principal, threadId),
          filterShell: (shell) =>
            ThreadAccessPolicy.isCollaboratorPrincipal(principal)
              ? policy.filterShell(principal, shell)
              : shell,
          authorize: (method, payload) =>
            refusePeerLinkRpc(method).pipe(
              Effect.andThen(refuseClosedFeatureRpc(method)),
              Effect.andThen(refuseSecretProviderRpc(method, payload)),
              Effect.andThen(refuseGroupBotGuestShare(chatBots, method, payload)),
              Effect.andThen(policy.authorizeCall(principal, method, payload)),
            ),
        }),
    );
