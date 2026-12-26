import { useAtomValue } from "@effect/atom-react";
import { deadlineAfter } from "@t3tools/client-runtime/clock";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { type ReactNode, useEffect, useEffectEvent, useLayoutEffect, useState } from "react";

import { useFwaiAccount } from "../../fwaiAccount/useFwaiAccount";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { personalAgent } from "../../state/personalAgent";
import { expectsPrimaryEnvironment } from "../../state/shell";
import { buildThreadRouteParams } from "../../threadRoutes";
import { assistantHomeDecision, assistantHomeLaunch } from "./assistantHome";
import { useProfessionalMode, useProfessionalModeLoaded } from "./professionalMode";

const ASSISTANT_HOME_TIMEOUT_MS = 5_000;

/** The page at `/`: the assistant when the app opens there in general mode, else `newChat`. */
export function AssistantHomeGate({ newChat }: { readonly newChat: ReactNode }) {
  const [opening] = useState(() => assistantHomeLaunch.pending());
  return opening ? <OpeningHome newChat={newChat} /> : newChat;
}

function useAssistantComputer(agent: ScopedThreadRef | null) {
  const { environments, isReady } = useEnvironments();
  const primaryId = usePrimaryEnvironmentId();
  const environment = environments.find((entry) => entry.environmentId === agent?.environmentId);
  if (environment === undefined) {
    const allKnown = isReady && (primaryId !== null || !expectsPrimaryEnvironment());
    return allKnown ? "unavailable" : "pending";
  }
  switch (environment.connection.phase) {
    case "connected":
      return "connected";
    case "offline":
    case "error":
    case "unsupported":
      return "unavailable";
    default:
      return "pending";
  }
}

function OpeningHome({ newChat }: { readonly newChat: ReactNode }) {
  const router = useRouter();
  const professional = useProfessionalMode();
  const modeLoaded = useProfessionalModeLoaded();
  const account = useFwaiAccount().status;
  const { networkStatus } = useEnvironments();
  const { agent, loaded, error } = useAtomValue(personalAgent.stateValueAtom);
  const computer = useAssistantComputer(agent);
  const [deadline] = useState(() => deadlineAfter(ASSISTANT_HOME_TIMEOUT_MS));
  const [settled, setSettled] = useState<"newChat" | ScopedThreadRef | null>(null);
  const timedOut = useDeadlinePassed(settled === null ? deadline : null);
  const decision =
    settled !== null
      ? settled === "newChat"
        ? settled
        : "assistant"
      : assistantHomeDecision({
          mode: !modeLoaded ? "loading" : professional ? "professional" : "general",
          account,
          hasAgent: agent !== null,
          agentRead: loaded || Option.isSome(error) || networkStatus === "offline",
          computer,
          timedOut,
        });
  // The first answer stands: an agent that turns on later never takes this page away.
  if (settled === null && decision !== "wait") {
    setSettled(decision === "assistant" && agent !== null ? agent : "newChat");
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the app-wide launch record, which the bootstrap-thread navigation reads, what this page decided
  useLayoutEffect(() => {
    if (decision !== "wait") assistantHomeLaunch.settle(decision);
  }, [decision]);

  const assistant = settled === "newChat" ? null : settled;
  const openAssistant = useEffectEvent((thread: ScopedThreadRef) => {
    // A link or notification may have moved the router on while this page is still mounted.
    const atHome = () => router.state.location.pathname === "/";
    if (!atHome()) return;
    router
      .navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(thread),
        replace: true,
      })
      .catch(() => {
        if (atHome()) setSettled("newChat");
      });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- navigates from the index to the assistant's thread once that is the answer
  useEffect(() => {
    if (assistant !== null) openAssistant(assistant);
  }, [assistant]);

  return decision === "newChat" ? newChat : null;
}
