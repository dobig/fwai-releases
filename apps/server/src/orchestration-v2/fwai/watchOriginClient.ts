// fwai: the owner client a run the owner's message did not itself start may still use. A
// pull request watch the owner's turn starts keeps that turn's session, and each of its wakes
// borrows it as a wake-up after the turn does; the owner's async answer starts its run from the
// client it answered in.
import type { OrchestrationV2Run, ThreadPullRequestWatch } from "@t3tools/contracts";

type WatchIdentity = Pick<
  ThreadPullRequestWatch,
  "actingAccountId" | "originBotDeliveryId" | "unattended" | "originClientSessionId"
>;

/** The owner's own: no other account, no group chat request, someone there to answer. */
const isOwners = (watch: WatchIdentity) =>
  watch.actingAccountId === undefined &&
  watch.originBotDeliveryId === undefined &&
  watch.unattended !== true;

/**
 * The watch with the client it keeps: a start takes its caller's (none from a client or a run
 * that is not the owner's), a sync keeps the one the watch had. Only the owner's watch keeps one.
 */
export const withWatchClient = <W extends WatchIdentity>(
  watch: W,
  command: { readonly type: string; readonly originClientSessionId?: string | undefined },
  existing: WatchIdentity | undefined,
): W => {
  const started =
    command.type === "thread.pull-request.watch"
      ? command.originClientSessionId
      : existing?.originClientSessionId;
  const client = isOwners(watch) ? started : undefined;
  if (client === watch.originClientSessionId) return watch;
  const { originClientSessionId: _client, ...rest } = watch;
  return (client === undefined ? rest : { ...rest, originClientSessionId: client }) as W;
};

/**
 * The client a wake of these watches borrows: only when every one is the owner's and has one, the
 * client of the latest started.
 */
export const watchWakeClientFields = (
  watches: ReadonlyArray<(WatchIdentity & Pick<ThreadPullRequestWatch, "startedAt">) | undefined>,
): Pick<OrchestrationV2Run, "originClientSessionId" | "inheritedOriginClient"> => {
  let latest: (WatchIdentity & Pick<ThreadPullRequestWatch, "startedAt">) | undefined;
  for (const watch of watches) {
    if (watch === undefined || !isOwners(watch) || watch.originClientSessionId === undefined) {
      return {};
    }
    if (latest === undefined || watch.startedAt > latest.startedAt) latest = watch;
  }
  return latest?.originClientSessionId === undefined
    ? {}
    : { originClientSessionId: latest.originClientSessionId, inheritedOriginClient: true };
};

/**
 * The client the run an async answer starts uses: the one the owner answered in, never for an
 * agent's answer or a question a colleague's, group chat's or unattended run asked.
 */
export const answerClientFields = (
  command: {
    readonly originClientSessionId?: string | undefined;
    readonly createdBy?: string | undefined;
  },
  identity: Omit<WatchIdentity, "originClientSessionId">,
): Pick<OrchestrationV2Run, "originClientSessionId"> =>
  command.originClientSessionId === undefined ||
  command.createdBy === "agent" ||
  !isOwners(identity)
    ? {}
    : { originClientSessionId: command.originClientSessionId };
