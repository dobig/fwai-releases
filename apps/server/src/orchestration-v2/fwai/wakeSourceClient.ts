// fwai: the owner client a run the owner's message did not start itself borrows from the run it
// comes of. Every automatic wake names its source run and takes this, so a chat send from it still
// reaches the owner's client; nobody else's run lends one.
import type { OrchestrationV2Run } from "@t3tools/contracts";

export type ClientSource = Partial<
  Pick<
    OrchestrationV2Run,
    "actingAccountId" | "originBotDeliveryId" | "unattended" | "originClientSessionId"
  >
>;

/** The owner's own: no other account, no group chat request, someone there to answer. */
export const isOwners = (source: Omit<ClientSource, "originClientSessionId">) =>
  source.actingAccountId === undefined &&
  source.originBotDeliveryId === undefined &&
  source.unattended !== true;

/**
 * The client a run that comes of `source` borrows: the source's, only when it is the owner's run.
 * Always marked borrowed, so its account and client calls still ask the owner.
 */
export const sourceClientFields = (
  source: ClientSource | undefined,
): Pick<OrchestrationV2Run, "originClientSessionId" | "inheritedOriginClient"> =>
  source?.originClientSessionId === undefined || !isOwners(source)
    ? {}
    : { originClientSessionId: source.originClientSessionId, inheritedOriginClient: true };
