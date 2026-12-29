// fwai: managing plugins from the phone: the own, connected environments with Labs → Plugins on,
// how many plugins wait for review there, and the review cards a thread shows. Everything follows
// the plugin subscription's pushes; nothing here polls.
import {
  type FwaiPluginStageCall,
  fwaiPluginStageCalls,
  sameFwaiPluginStageCalls,
} from "@t3tools/client-runtime/fwai/plugins/reviewCards";
import type { EnvironmentId, FwaiPluginSummary, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { orchestrationEnvironment } from "../../state/orchestration";
import { connectedEnvironmentIdsAtom, environmentPresentations } from "../../state/presentation";
import { sharedEnvironmentAtom } from "../../state/sharing";
import { environmentThreadDetails } from "../../state/threads";
import { fwaiLivePluginsAtom, ownEnvironmentIdsAtom } from "./pluginState";
import { fwaiThreadPluginReviewCards } from "./pluginReviewCardsModel";

const sameIds = (a: ReadonlyArray<EnvironmentId>, b: ReadonlyArray<EnvironmentId>) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

/** Own connected environments with Labs → Plugins on: where the phone lists and manages plugins. */
export const fwaiPluginEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
  const own = get(ownEnvironmentIdsAtom);
  const configs = get(environmentPresentations.serverConfigsAtom);
  const next =
    own === null
      ? []
      : get(connectedEnvironmentIdsAtom).filter(
          (environmentId) =>
            own.has(environmentId) &&
            configs.get(environmentId)?.settings.fwaiPluginsEnabled === true,
        );
  const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
  return previous !== null && sameIds(previous, next) ? previous : next;
}).pipe(Atom.withLabel("fwai-plugins:managed-environments"));

/** Plugins waiting for the owner's review across those environments. */
export const fwaiPluginsWaitingCountAtom = Atom.make((get): number =>
  get(fwaiPluginEnvironmentIdsAtom).reduce(
    (count, environmentId) =>
      count +
      (get(fwaiLivePluginsAtom(environmentId)) ?? []).filter(
        (plugin) => plugin.pendingRevision !== null,
      ).length,
    0,
  ),
).pipe(Atom.withLabel("fwai-plugins:waiting-count"));

const refOf = (key: string) => {
  const separator = key.indexOf("\u0000");
  return {
    environmentId: key.slice(0, separator) as EnvironmentId,
    threadId: key.slice(separator + 1) as ThreadId,
  };
};

const stageCallsAtom = Atom.family((key: string) =>
  Atom.make((get): ReadonlyArray<FwaiPluginStageCall> => {
    const next = fwaiPluginStageCalls(
      get(environmentThreadDetails.timelineVisibleTurnItemsAtom(refOf(key))),
    );
    const previous = Option.getOrNull(get.self<ReadonlyArray<FwaiPluginStageCall>>());
    return previous !== null && sameFwaiPluginStageCalls(previous, next) ? previous : next;
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`fwai-plugins:stage-calls:${key}`)),
);

const NO_CARDS: ReadonlyArray<FwaiPluginSummary> = [];

const reviewCardsAtom = Atom.family((key: string) =>
  Atom.make((get): ReadonlyArray<FwaiPluginSummary> => {
    const { environmentId } = refOf(key);
    const next = fwaiThreadPluginReviewCards({
      sharedEnvironment: get(sharedEnvironmentAtom(environmentId)),
      plugins: () => get(fwaiLivePluginsAtom(environmentId)),
      calls: () => get(stageCallsAtom(key)),
      // A settled call's result never changes, so each is fetched once and kept.
      fullOutput: (call) => {
        const result = get(
          orchestrationEnvironment.turnItem({
            environmentId,
            input: { threadId: call.threadId, itemId: call.itemId, revision: call.revision },
          }),
        );
        const item = AsyncResult.isSuccess(result) ? result.value.item : null;
        return item?.type === "dynamic_tool" ? item.output : undefined;
      },
    });
    const previous = Option.getOrNull(get.self<ReadonlyArray<FwaiPluginSummary>>());
    return previous !== null &&
      previous.length === next.length &&
      previous.every((plugin, index) => plugin === next[index])
      ? previous
      : next.length === 0
        ? NO_CARDS
        : next;
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`fwai-plugins:review-cards:${key}`)),
);

/** The plugins a thread's own agent submitted that still wait, with that exact revision. */
export const fwaiThreadPluginReviewCardsAtom = (environmentId: EnvironmentId, threadId: ThreadId) =>
  reviewCardsAtom(`${environmentId}\u0000${threadId}`);
