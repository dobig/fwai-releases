// fwai: which colleague request a thread works for. Its marker is the request's work key, kept on
// the thread: such a thread, and every thread it starts, runs without the owner's vault and writes
// only to threads of the same request (mcp/fwai/agentWorkGate.ts).
import type { OrchestrationV2AppThread } from "@t3tools/contracts";

import { WORK_THREAD_PREFIX } from "./personalAgentPolicy.ts";

/** The work key in a colleague's work thread's own id; null for every other thread. */
export const workKeyOfThreadId = (threadId: string) =>
  threadId.startsWith(WORK_THREAD_PREFIX) ? threadId.slice(WORK_THREAD_PREFIX.length) : null;

/** The stored marker, else the key in the id, so work threads made before the marker count. */
export const threadMarker = (
  thread: Pick<OrchestrationV2AppThread, "id" | "originAgentRequestId">,
): string | undefined => thread.originAgentRequestId ?? workKeyOfThreadId(thread.id) ?? undefined;

export const markerFields = (marker: string | undefined) =>
  marker === undefined ? {} : { originAgentRequestId: marker };
