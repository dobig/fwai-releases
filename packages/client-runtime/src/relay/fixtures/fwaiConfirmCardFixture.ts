import { type FwaiConfirmCard, FwaiConfirmCardId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  FIXTURE_RETRY_DELIVERY_ID,
  FIXTURE_RETRY_REQUEST,
  FIXTURE_WAITING_DELIVERY_ID,
  FIXTURE_WAITING_REQUEST,
} from "./fwaiChatFixtureData.ts";

// fwai: the approvals Planner's open group request waits on, as its environment would push them:
// a vault entry by name, and a thread outside its own; and the one Bob's retried request waits on.
// Real lengths, so the cards read as in use.

const MINUTE = 60_000;

/** Planner's three cards, in `threadId` (its side chat), as of `nowMs`. */
export function chatFixtureConfirmCards(nowMs: number, threadId: string): Array<FwaiConfirmCard> {
  const at = (minutesAgo: number) =>
    DateTime.formatIso(DateTime.makeUnsafe(nowMs - minutesAgo * MINUTE));
  const requestOf = (person: string, request: string) => ({
    kind: "user" as const,
    bot: "Planner",
    group: "Release crew",
    person,
    request: request.length > 160 ? `${request.slice(0, 160)}…` : request,
  });
  const alice = requestOf("@Alice Chen", FIXTURE_WAITING_REQUEST);
  const card = (
    id: string,
    minutesAgo: number,
    input: Pick<FwaiConfirmCard, "tool" | "permissions" | "arguments" | "note" | "need">,
    requester = alice,
    deliveryId = FIXTURE_WAITING_DELIVERY_ID,
  ): FwaiConfirmCard => ({
    cardId: FwaiConfirmCardId.make(`fixture-card-${id}`),
    threadId: ThreadId.make(threadId),
    deliveryId,
    lasting: false,
    requester,
    summary: `${requester.person} in "${requester.group}" asked ${requester.bot}: ${requester.request}`,
    createdAt: at(minutesAgo),
    expiresAt: at(minutesAgo - 60),
    ...input,
  });
  return [
    card("vault", 5, {
      tool: "request_secret",
      permissions: ["fwai.secrets.use"],
      need: { kind: "vault-use", name: "STAGING_DASHBOARD_TOKEN" },
      arguments: JSON.stringify(
        {
          name: "STAGING_DASHBOARD_TOKEN",
          label: "Staging release dashboard",
          delivery: "secretRef",
        },
        null,
        2,
      ),
      note: "The release dashboard needs a login to export last night's staging build table; Alice said the token is in the vault.",
    }),
    card("thread", 4, {
      tool: "fwai_code_thread_read",
      permissions: ["fwai.threads.read"],
      need: { kind: "elsewhere", target: "thread" },
      arguments: JSON.stringify(
        { threadId: "thread-release-notes-2-4", limit: 40, includeToolCalls: false },
        null,
        2,
      ),
      note: 'To compare the build numbers with what "Release notes 2.4" says shipped.',
    }),
    card(
      "retry",
      14,
      {
        tool: "fwai_code_thread_read",
        permissions: ["fwai.threads.read"],
        need: { kind: "elsewhere", target: "thread" },
        arguments: JSON.stringify(
          { threadId: "thread-db-migrations", limit: 60, includeToolCalls: false },
          null,
          2,
        ),
        note: 'The migration notes for 2.4 are in the "DB migrations" thread, which is not this one.',
      },
      requestOf("@Bob Park", FIXTURE_RETRY_REQUEST),
      FIXTURE_RETRY_DELIVERY_ID,
    ),
  ];
}
