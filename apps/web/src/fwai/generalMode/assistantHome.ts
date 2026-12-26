// fwai: general mode opens on the personal assistant (dobig/fwai_code#831). Only opening the app at
// its index goes there: links, notifications, reloads of a thread and later visits to `/` do not.
import type { AnyRouter } from "@tanstack/react-router";

import { isShellLessPage } from "../../components/sidebar/mainAppLocation";
import { readProfessionalMode } from "./professionalMode";

type AssistantHomeDecision = "wait" | "assistant" | "newChat";

export function assistantHomeDecision(input: {
  readonly mode: "loading" | "general" | "professional";
  readonly account: "loading" | "signedIn" | "signedOut" | "codeRequired";
  readonly hasAgent: boolean;
  /** The relay said whether there is an agent, or could not. */
  readonly agentRead: boolean;
  /** The computer the agent runs on, as this client sees it. */
  readonly computer: "connected" | "pending" | "unavailable";
  readonly timedOut: boolean;
}): AssistantHomeDecision {
  if (input.mode === "professional") return "newChat";
  if (input.account === "signedOut" || input.account === "codeRequired") return "newChat";
  if (input.timedOut) return "newChat";
  if (input.mode === "loading" || input.account === "loading") return "wait";
  if (!input.hasAgent) return input.agentRead ? "newChat" : "wait";
  if (input.computer === "pending") return "wait";
  return input.computer === "connected" ? "assistant" : "newChat";
}

/** Signing in, pairing and the Welcome page come before the app opens, and all lead to `/`. */
export const isOpening = (pathname: string) =>
  pathname === "/" || /^\/welcome\/?$/.test(pathname) || isShellLessPage(pathname);

/**
 * Whether the app is still opening. Its first page other than `/`, or the answer given at `/`, ends
 * that. After "assistant" the launch is held until the thread shows, so no other start-up
 * navigation from `/` replaces it.
 */
export function createAssistantHomeLaunch(pathname: string | null) {
  let pending = pathname !== null && isOpening(pathname);
  let opening = false;
  return {
    pending: () => pending,
    held: () => pending || opening,
    settle: (decision: "assistant" | "newChat") => {
      pending = false;
      opening = decision === "assistant";
    },
    visited: (next: string) => {
      if (isOpening(next)) return;
      pending = false;
      opening = false;
    },
  };
}

let launch = createAssistantHomeLaunch(null);

/** Called once with the router, before the first route renders. */
export function startAssistantHome(router: AnyRouter): () => void {
  launch = createAssistantHomeLaunch(router.state.location.pathname);
  return router.subscribe("onResolved", (event) => launch.visited(event.toLocation.pathname));
}

export const assistantHomeLaunch = {
  pending: () => launch.pending(),
  settle: (decision: "assistant" | "newChat") => launch.settle(decision),
};

/** For upstream's own start-up navigation from `/`, the CLI's bootstrap thread. */
export const assistantHomeHoldsLaunch = () => launch.held() && !readProfessionalMode();
