import { isPersonalAgentWindowThreadId } from "@t3tools/client-runtime/fwai/personal-agent-threads";
import { FWAI_BOT_NAME, type ScopedThreadRef, type ThreadId } from "@t3tools/contracts";

import { AgentGlyph } from "./AgentGlyph";

/** Marks the agent's conversation, whose rows leave room for its face (agentConversation.css). */
export const agentConversationProps = (threadId: ThreadId) =>
  isPersonalAgentWindowThreadId(threadId) ? { "data-fwai-agent-conversation": "" } : {};

/** The agent's face and name on what it says in its own conversation, always wide awake. */
export function AgentMessageFace({ threadRef }: { readonly threadRef: ScopedThreadRef | null }) {
  return threadRef !== null && isPersonalAgentWindowThreadId(threadRef.threadId) ? (
    <AgentFace />
  ) : null;
}

export function AgentFace() {
  return (
    <div className="relative px-1 pb-0.5 font-medium text-sm">
      <span className="absolute top-0 -left-10 text-primary">
        <AgentGlyph mood="awake" className="size-8" />
      </span>
      {FWAI_BOT_NAME}
    </div>
  );
}
