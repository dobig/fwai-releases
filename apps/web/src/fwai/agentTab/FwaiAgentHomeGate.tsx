// fwai: "Use Agent as home page" at `/` (dobig/fwai_code#757). With it on, a launch at `/` waits
// (bounded) for the relay to name the agent and opens it instead of starting a draft; anything
// else, and every later visit to `/`, renders `fallback`, the page `/` always showed.
import { useAtomValue } from "@effect/atom-react";
import {
  agentHomeDecision,
  type AgentHomeDecision,
} from "@t3tools/client-runtime/fwai/agent-tab/agentTab";
import { deadlineAfter } from "@t3tools/client-runtime/clock";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Navigate } from "@tanstack/react-router";
import { type ReactNode, useLayoutEffect, useState } from "react";

import { buildThreadRouteParams } from "~/threadRoutes";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { agentHomeLaunch, useAgentHomeSwitch } from "./agentHome";
import { agentStateAtom, useAgentTabAccount } from "./agentTabState";
import { AGENT_READ_TIMEOUT_MS } from "./FwaiAgentPage";

export function FwaiAgentHomeGate(props: { readonly fallback: ReactNode }) {
  const [enabled] = useAgentHomeSwitch();
  const account = useAgentTabAccount();
  const state = useAtomValue(agentStateAtom);
  return (
    <AgentHomeGateView
      enabled={enabled}
      account={account}
      agentState={state}
      fallback={props.fallback}
    />
  );
}

interface GateInputs {
  readonly account: "loading" | "signedIn" | "signedOut";
  readonly agentState: {
    readonly agent: ScopedThreadRef | null;
    readonly loaded: boolean;
    readonly failed: boolean;
  };
  readonly fallback: ReactNode;
}

export function AgentHomeGateView(props: GateInputs & { readonly enabled: boolean }) {
  const [indexLaunch] = useState(() => agentHomeLaunch.pending());
  if (!props.enabled || !indexLaunch) return props.fallback;
  return <AgentHomeDecisionView {...props} />;
}

type Decided =
  | { readonly kind: "agent"; readonly ref: ScopedThreadRef }
  | { readonly kind: "threads" };

function AgentHomeDecisionView(props: GateInputs) {
  const [deadline] = useState(() => deadlineAfter(AGENT_READ_TIMEOUT_MS));
  const [decided, setDecided] = useState<Decided | null>(null);
  const decide = (timedOut: boolean): AgentHomeDecision =>
    agentHomeDecision({
      enabled: true,
      indexLaunch: true,
      account: props.account,
      agentState: props.agentState,
      timedOut,
    });
  const waiting = decided === null && decide(false) === "wait";
  const timedOut = useDeadlinePassed(waiting ? deadline : null);
  const decision = decide(timedOut);
  const agent = props.agentState.agent;
  // The first answer stands: an agent that turns on later never pulls this page away.
  if (decided === null && decision !== "wait") {
    setDecided(
      decision === "agent" && agent !== null
        ? { kind: "agent", ref: { environmentId: agent.environmentId, threadId: agent.threadId } }
        : { kind: "threads" },
    );
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the app-wide launch record (read by the bootstrap-thread navigation) what this page decided
  useLayoutEffect(() => {
    if (decided !== null) agentHomeLaunch.settle(decided.kind);
  }, [decided]);
  if (decided === null) return null;
  if (decided.kind === "threads") return props.fallback;
  return (
    <Navigate to="/$environmentId/$threadId" params={buildThreadRouteParams(decided.ref)} replace />
  );
}
