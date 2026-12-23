// fwai: a tool's provider sign-in, started in the client whose message started the run, as its
// Settings would start it: the client picks where the callback goes, opens the page itself when
// it can, and the desktop shell catches a callback to this computer.
import type {
  EnvironmentId,
  ProviderAuthCompleteInput,
  ProviderAuthRespondInput,
  ProviderAuthStartInput,
  ProviderAuthState,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";

import type { FwaiClientActionAnswer } from "./fwaiClientActions.ts";
import { type AtomCommandResult, runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

/** How long the answer waits for the flow to show its page, link or prompt. */
export const FWAI_PROVIDER_SIGN_IN_WAIT_MS = 15_000;

export interface FwaiProviderSignInClient {
  /** Where the client's Settings sends this sign-in's callback; undefined leaves the default. */
  readonly callbackMode?: "server" | "client";
  readonly start: (input: ProviderAuthStartInput) => Promise<ProviderAuthState>;
  /** The flow's state once it shows a page or ends, or the latest after `waitMs`. */
  readonly settled: (flowId: string, waitMs: number) => Promise<ProviderAuthState | null>;
  readonly respond: (input: ProviderAuthRespondInput) => Promise<void>;
  readonly complete: (input: ProviderAuthCompleteInput) => Promise<void>;
  /** Opens the page on this device; absent where the client cannot without the user's click. */
  readonly open?: (url: string) => Promise<boolean>;
  /** The desktop shell: opens the page and waits for the provider's callback to this computer. */
  readonly receiveCallback?: (url: string) => Promise<string>;
}

/** Whether the flow is past its start: showing what the user does next, or ended. */
export const fwaiProviderSignInSettled = (state: ProviderAuthState | null, flowId: string) =>
  state !== null && state.flowId === flowId && state.phase !== "starting" && state.phase !== "idle";

/** The page the user opens to sign in, if the flow has one. */
export const fwaiProviderSignInPage = (state: ProviderAuthState): string | null =>
  state.phase !== "waiting"
    ? null
    : state.interaction?.type === "browser" || state.interaction?.type === "deviceCode"
      ? state.interaction.url
      : state.authorizationUrl;

export async function runFwaiProviderSignInClientAction(
  client: FwaiProviderSignInClient,
  input: { readonly instanceId: string; readonly methodId?: string },
  options: { readonly waitMs?: number } = {},
): Promise<FwaiClientActionAnswer> {
  const instanceId = input.instanceId as ProviderAuthStartInput["instanceId"];
  const started = await client.start({
    instanceId,
    ...(input.methodId === undefined ? {} : { methodId: input.methodId }),
    ...(client.callbackMode === undefined ? {} : { callbackMode: client.callbackMode }),
  });
  const flowId = started.flowId;
  const state =
    flowId === null || fwaiProviderSignInSettled(started, flowId)
      ? started
      : ((await client.settled(flowId, options.waitMs ?? FWAI_PROVIDER_SIGN_IN_WAIT_MS)) ??
        started);
  const page = fwaiProviderSignInPage(state);
  const answer = (opened: boolean, afterAnswer: () => void = () => undefined) => ({
    outcome: {
      type: "ok" as const,
      result: { action: "provider_sign_in" as const, flow: state, opened },
    },
    afterAnswer,
  });
  const open = client.open;
  // A client that cannot open the page leaves the provider's prompt to the user or `respond`.
  if (page === null || flowId === null || open === undefined) return answer(false);
  const interaction = state.interaction;
  if (interaction?.type === "browser" && interaction.requiresConsent) {
    // What the person's click on Open does in Settings: accept the provider's prompt first.
    await client.respond({
      instanceId,
      flowId,
      interactionId: interaction.id,
      response: { type: "browser", action: "accept" },
    });
  }
  const receive = client.receiveCallback;
  const catches =
    receive !== undefined &&
    client.callbackMode === "client" &&
    (interaction === null ||
      interaction === undefined ||
      (interaction.type === "browser" && interaction.acceptsCallback !== false));
  if (catches) {
    // The callback can take minutes; the tool hears the page is open and the flow goes on. If it
    // never comes, the flow stays waiting in Settings, where the user can paste it instead.
    return answer(true, () => {
      void receive(page)
        .then((callbackUrl) => client.complete({ instanceId, flowId, callbackUrl }))
        .catch((cause: unknown) =>
          // oxlint-disable-next-line effecttsgo/global-console -- the client action runs as promises, outside an Effect runtime.
          console.warn("[fwai] The provider's sign-in callback did not finish.", cause),
        );
    });
  }
  return answer(await open(page).catch(() => false));
}

type ServerEnvironmentAtoms = ReturnType<typeof createServerEnvironmentAtoms>;

const succeeded = async <A>(result: Promise<AtomCommandResult<A, unknown>>): Promise<A> => {
  const settled = await result;
  if (settled._tag === "Success") return settled.value;
  const error = squashAtomCommandFailure(settled);
  throw error instanceof Error ? error : new Error("The environment refused the sign-in.");
};

/** The sign-in commands of `environmentId` through a client's own environment atoms. */
export function fwaiProviderSignInClientFor(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly server: Pick<
    ServerEnvironmentAtoms,
    "startProviderAuth" | "respondProviderAuth" | "completeProviderAuth" | "providerAuthState"
  >;
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly callbackMode?: "server" | "client";
  readonly open?: (url: string) => Promise<boolean>;
  readonly receiveCallback?: (url: string) => Promise<string>;
}): FwaiProviderSignInClient {
  const { registry, server, environmentId } = input;
  const quiet = { reportFailure: false, reportDefect: false } as const;
  return {
    ...(input.callbackMode === undefined ? {} : { callbackMode: input.callbackMode }),
    start: (start) =>
      succeeded(
        runAtomCommand(registry, server.startProviderAuth, { environmentId, input: start }, quiet),
      ),
    respond: (respond) =>
      succeeded(
        runAtomCommand(
          registry,
          server.respondProviderAuth,
          { environmentId, input: respond },
          quiet,
        ),
      ).then(() => undefined),
    complete: (complete) =>
      succeeded(
        runAtomCommand(
          registry,
          server.completeProviderAuth,
          { environmentId, input: complete },
          quiet,
        ),
      ).then(() => undefined),
    settled: (flowId, waitMs) =>
      new Promise((resolve) => {
        const atom = server.providerAuthState({
          environmentId,
          input: { instanceId: input.instanceId },
        });
        let latest: ProviderAuthState | null = null;
        let done = false;
        let unsubscribe = () => undefined as void;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          unsubscribe();
          resolve(latest);
        };
        // oxlint-disable-next-line effecttsgo/global-timers -- the client action runs as promises, outside an Effect runtime.
        const timer = setTimeout(finish, waitMs);
        unsubscribe = registry.subscribe(
          atom,
          (result) => {
            // A failed subscription cannot report the flow any more.
            if (AsyncResult.isFailure(result)) return finish();
            if (!AsyncResult.isSuccess(result) || result.value?.flowId !== flowId) return;
            latest = result.value;
            if (fwaiProviderSignInSettled(latest, flowId)) finish();
          },
          { immediate: true },
        );
        if (done) unsubscribe();
      }),
    ...(input.open === undefined ? {} : { open: input.open }),
    ...(input.receiveCallback === undefined ? {} : { receiveCallback: input.receiveCallback }),
  };
}
