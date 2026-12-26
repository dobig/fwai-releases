import { requestsAwaitingDecision } from "@t3tools/client-runtime/sharing/personal-agent";
import type { AnyRouter } from "@tanstack/react-router";
import type { AtomRegistry } from "effect/reactivity";
import { getMessages, msg, part, plural } from "gt-react";

import { readProfessionalMode } from "../../fwai/generalMode/professionalMode";
import { personalAgent } from "../../state/personalAgent";
import { toastManager } from "../ui/toast";
import { openPersonalAgent } from "./openPersonalAgent";

/**
 * Tells the person when a request, or a drafted answer after approved work, waits for them (#22).
 * The first list after start-up is what was already waiting, so it is not announced.
 */
export function startAgentRequestNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  let seen: Set<string> | null = null;
  const review = () => void openPersonalAgent(router);
  const announce = async (count: number) => {
    const m = await getMessages();
    const title = m(
      msg`${plural({ count }, { one: "A request waits for your approval", other: part`${{ count }} requests wait for your approval` })}`,
    );
    toastManager.add({
      type: "info",
      title,
      description: readProfessionalMode()
        ? m(msg("Your personal agent prepared it; nothing is sent until you decide."))
        : m(msg("Your personal assistant prepared it; nothing is sent until you decide.")),
      actionProps: { children: m(msg("Review")), onClick: review },
    });
    if (
      typeof Notification !== "undefined" &&
      Notification.permission === "granted" &&
      typeof document !== "undefined" &&
      document.hidden
    ) {
      const notification = new Notification(title, { tag: "fwai-agent-requests" });
      notification.addEventListener("click", review);
    }
  };
  return registry.subscribe(
    personalAgent.stateValueAtom,
    (state) => {
      if (!state.loaded) return;
      const waiting = requestsAwaitingDecision(state.inbox);
      const keys = new Set(
        waiting.map((request) => `${request.id}:${request.proposal?.proposedAt ?? ""}`),
      );
      const previous = seen;
      seen = keys;
      if (previous === null) return;
      const fresh = [...keys].filter((key) => !previous.has(key)).length;
      if (fresh === 0) return;
      void announce(fresh);
    },
    { immediate: true },
  );
}
