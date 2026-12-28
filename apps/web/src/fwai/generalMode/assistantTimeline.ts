import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type AgentRequest, agentRequestAwaitsOwner } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import type { MessagesTimelineRow } from "../../components/chat/MessagesTimeline.logic";
import { personalAgent } from "../../state/personalAgent";
import { useProfessionalMode } from "./professionalMode";

/** What the assistant says in its own thread besides the conversation the server holds. */
export type AssistantSaidRow = {
  readonly kind: "fwai-assistant";
  readonly id: string;
  readonly createdAt: string;
  /** Null is the greeting. */
  readonly request: AgentRequest | null;
};

const GREETING: AssistantSaidRow = {
  kind: "fwai-assistant",
  id: "fwai-assistant:greeting",
  createdAt: "",
  request: null,
};

/** The assistant speaks when its proposal is ready, and again after work the owner approved. */
const saidAt = (request: AgentRequest) => request.proposal?.proposedAt ?? request.createdAt;

function createAssistantRowsProjector() {
  let previous: ReadonlyArray<AssistantSaidRow> = [];
  return (inbox: ReadonlyArray<AgentRequest>): ReadonlyArray<AssistantSaidRow> => {
    const known = new Map(previous.map((row) => [row.id, row]));
    const next = inbox
      .map((request): AssistantSaidRow => {
        const id = `fwai-assistant:${request.id}`;
        const row = known.get(id);
        // Every refresh decodes the inbox anew; an unchanged request keeps its row.
        return row?.request?.updatedAt === request.updatedAt && row.createdAt === saidAt(request)
          ? row
          : { kind: "fwai-assistant", id, createdAt: saidAt(request), request };
      })
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    if (next.length === previous.length && next.every((row, index) => row === previous[index])) {
      return previous;
    }
    previous = next;
    return next;
  };
}

/** The assistant's rows for its own thread; null for any other, which never re-renders for them. */
const assistantRowsAtom = Atom.family((threadKey: string) => {
  const project = createAssistantRowsProjector();
  return Atom.make((get) => {
    const { agent, inbox } = get(personalAgent.stateValueAtom);
    return agent !== null &&
      scopedThreadKey(scopeThreadRef(agent.environmentId, agent.threadId)) === threadKey
      ? project(inbox)
      : null;
  });
});

/**
 * Puts each request where it was said: before the user's next message, so it never splits a turn,
 * and after everything when none followed. While older turns are not loaded, what came before the
 * first loaded one waits for them, but a request that waits for the owner shows at the end.
 */
export function withAssistantRows(
  rows: MessagesTimelineRow[],
  said: ReadonlyArray<AssistantSaidRow>,
  hasMoreHistory: boolean,
): MessagesTimelineRow[] {
  const loadedFrom = hasMoreHistory ? (rows.find((row) => row.createdAt)?.createdAt ?? null) : null;
  const pending = loadedFrom === null ? said : said.filter((row) => row.createdAt >= loadedFrom);
  const result: MessagesTimelineRow[] = hasMoreHistory ? [] : [GREETING];
  let next = 0;
  for (const row of rows) {
    if (row.kind === "message" && row.message.role === "user") {
      while (next < pending.length && pending[next]!.createdAt < row.createdAt) {
        result.push(pending[next]!);
        next += 1;
      }
    }
    result.push(row);
  }
  if (loadedFrom !== null) {
    const overdue = (row: AssistantSaidRow) =>
      row.createdAt < loadedFrom && row.request !== null && agentRequestAwaitsOwner(row.request);
    result.push(...said.filter(overdue));
  }
  result.push(...pending.slice(next));
  return result;
}

export function useAssistantTimelineRows(
  rows: MessagesTimelineRow[],
  input: {
    readonly threadKey: string;
    readonly loading: boolean;
    readonly hasMoreHistory: boolean;
  },
): MessagesTimelineRow[] {
  const professional = useProfessionalMode();
  const said = useAtomValue(assistantRowsAtom(input.threadKey));
  if (professional || said === null || (input.loading && rows.length === 0)) return rows;
  return withAssistantRows(rows, said, input.hasMoreHistory);
}
