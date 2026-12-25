import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  type AccountEnvironment,
  type LinkCandidate,
  type LinkCommandInput,
  type LinkConfirmPlan,
  type LinkGroupChoice,
  linkCandidateKey,
  linkCommandPlan,
  linkPeerThreadIds,
} from "@t3tools/client-runtime/link-groups";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  LINK_MAX_MEMBERS,
  type LinkGroup,
  type LinkGroupId,
  type ScopedThreadRef,
  type ThreadId,
  type ThreadShare,
  ThreadShareError,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Atom, type AsyncResult } from "effect/reactivity";
import { useSyncExternalStore } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { useEnvironmentQuery } from "../../state/query";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { serverEnvironment } from "../../state/server";
import { useIsSharedEnvironment } from "../../state/sharing";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrganizationDirectory } from "../cloud/fwaiAccount";

/** Params of the "Link with…" sheet; strings, since they travel through navigation state. */
export type ThreadLinkPickerParams = {
  readonly environmentId: string;
  readonly threadId: string;
  /** Adds to this group instead of creating one. */
  readonly linkId?: string;
  /** `linkCandidateKey` of a thread checked when the sheet opens. */
  readonly preselect?: string;
  readonly purpose?: string;
  readonly ownPurpose?: string;
  readonly groupName?: string;
};

export function useOpenLinkPicker() {
  const navigation = useNavigation();
  return (
    threadRef: ScopedThreadRef,
    options: {
      readonly linkId?: LinkGroupId | null;
      readonly preselect?: LinkCandidate;
      readonly command?: LinkCommandInput;
    } = {},
  ) => {
    const { command } = options;
    const params: ThreadLinkPickerParams = {
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      ...(options.linkId ? { linkId: options.linkId } : {}),
      ...(options.preselect ? { preselect: linkCandidateKey(options.preselect.ref) } : {}),
      ...(command?.purpose ? { purpose: command.purpose } : {}),
      ...(command?.ownPurpose ? { ownPurpose: command.ownPurpose } : {}),
      ...(command?.groupName ? { groupName: command.groupName } : {}),
    };
    navigation.navigate("ThreadLinkPicker", params);
  };
}

export function useLinkGroupsSnapshot(environmentId: EnvironmentId | null) {
  return useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.linkGroupsLive({ environmentId, input: {} }),
  ).data;
}

const NOT_PERMITTED = Atom.make(false);

/** Whether the palette offers "Ask a colleague's agent" and "Link with…" for a thread. */
export function useThreadTeamActions(environmentId: EnvironmentId | null) {
  const isShared = useIsSharedEnvironment(environmentId);
  const canAsk = useAtomValue(
    environmentId === null
      ? NOT_PERMITTED
      : serverEnvironment.askPersonalAgent.permissionAtom(environmentId),
  );
  const canLink = useAtomValue(
    environmentId === null
      ? NOT_PERMITTED
      : serverEnvironment.createLinkGroup.permissionAtom(environmentId),
  );
  return { ask: canAsk && !isShared, link: canLink };
}

/** How many other threads share a link group with the thread. */
export function useThreadLinkPeerCount(environmentId: EnvironmentId, threadId: ThreadId): number {
  return linkPeerThreadIds(useLinkGroupsSnapshot(environmentId), threadId).length;
}

/** Environments linked to the signed-in account, from the relay's environment list. */
export function useAccountEnvironments(): ReadonlyMap<string, AccountEnvironment> {
  const discovered = useAtomValue(relayEnvironmentDiscovery.stateValueAtom).environments;
  const environments = new Map<string, AccountEnvironment>();
  for (const [environmentId, entry] of discovered) {
    environments.set(environmentId, {
      label: entry.environment.label,
      online: entry.availability === "online",
    });
  }
  return environments;
}

const subscribeToNothing = () => () => undefined;
const noVersion = () => 0;

/** A colleague's username for link plans, null until the directory resolves it. */
export function useLinkOwnerName(): (ownerSub: string) => string | null {
  const usernames = useOrganizationDirectory()?.usernames ?? null;
  useSyncExternalStore(
    usernames?.subscribe ?? subscribeToNothing,
    usernames?.getVersion ?? noVersion,
  );
  return (ownerSub) => {
    const name = usernames?.get(ownerSub);
    if (name === undefined) usernames?.request([ownerSub]);
    return name ?? null;
  };
}

const isThreadShareError = Schema.is(ThreadShareError);
const isDuplicateShare = (error: unknown) =>
  isThreadShareError(error) && error.reason === "duplicate";

const failureMessage = (error: unknown, fallback: string) =>
  error instanceof Error && error.message.trim() !== "" ? error.message : fallback;

export type LinkThreadsSubmitResult =
  | { readonly _tag: "Success" }
  | { readonly _tag: "Interrupted" }
  | { readonly _tag: "Failure"; readonly message: string };

/**
 * Carries out a confirmed link: the reverse shares first (a colleague's tasks to this thread need
 * them), then a new group or the members added to an existing one. The sheet and `/link` share it.
 */
export function useLinkThreadsSubmit() {
  const createLinkGroup = useAtomCommand(serverEnvironment.createLinkGroup, {
    reportFailure: false,
  });
  const setLinkMember = useAtomCommand(serverEnvironment.setLinkMember, { reportFailure: false });
  const grantThreadShare = useAtomCommand(serverEnvironment.grantThreadShare, {
    reportFailure: false,
  });

  return async (
    threadRef: ScopedThreadRef,
    input: {
      readonly plan: LinkConfirmPlan;
      /** Adds to this group; null creates one named `name` with `ownPurpose` for this thread. */
      readonly linkId: LinkGroupId | null;
      readonly name: string;
      readonly ownPurpose: string;
    },
  ): Promise<LinkThreadsSubmitResult> => {
    const fail = (
      result: AsyncResult.Failure<unknown, unknown>,
      fallback: string,
    ): LinkThreadsSubmitResult =>
      isAtomCommandInterrupted(result)
        ? { _tag: "Interrupted" }
        : { _tag: "Failure", message: failureMessage(squashAtomCommandFailure(result), fallback) };

    for (const grant of input.plan.grants) {
      const shared = await grantThreadShare({
        environmentId: threadRef.environmentId,
        input: grant,
      });
      if (shared._tag === "Failure" && !isDuplicateShare(squashAtomCommandFailure(shared))) {
        return fail(shared, `Could not share this thread with ${grant.target.label}.`);
      }
    }
    if (input.linkId === null) {
      const result = await createLinkGroup({
        environmentId: threadRef.environmentId,
        input: {
          name: input.name.trim(),
          members: [
            { threadId: threadRef.threadId, purpose: input.ownPurpose.trim() },
            ...input.plan.members,
          ],
        },
      });
      return result._tag === "Failure"
        ? fail(result, "Could not link the threads.")
        : { _tag: "Success" };
    }
    for (const member of input.plan.members) {
      const result = await setLinkMember({
        environmentId: threadRef.environmentId,
        input: { linkId: input.linkId, ...member },
      });
      if (result._tag === "Failure") return fail(result, "Could not add the threads.");
    }
    return { _tag: "Success" };
  };
}

/**
 * Runs `/link <thread>` once the candidate is known. Several shared groups, or a share back to a
 * colleague, go to the "Link with…" sheet, where the person picks the group or confirms the share.
 * Resolves to whether the composer should clear.
 */
export function useRunLinkCommand() {
  const submitLink = useLinkThreadsSubmit();
  const openPicker = useOpenLinkPicker();
  return async (
    threadRef: ScopedThreadRef,
    input: {
      readonly candidate: LinkCandidate;
      readonly currentTitle: string | undefined;
      readonly currentPurpose?: string;
      readonly currentShares: ReadonlyArray<ThreadShare>;
      readonly groups: ReadonlyArray<LinkGroup>;
      readonly ownerName: (ownerSub: string) => string | null;
      readonly command: LinkCommandInput;
      readonly choice?: LinkGroupChoice;
    },
  ): Promise<boolean> => {
    const { candidate, command } = input;
    const plan = linkCommandPlan({ current: threadRef, ...input });
    switch (plan.kind) {
      case "choose":
        openPicker(threadRef, { preselect: candidate, command });
        return true;
      case "confirm":
        openPicker(threadRef, { linkId: plan.linkId, preselect: candidate, command });
        return true;
      case "linked":
        Dialog.alert(`Already linked with ${candidate.title}`, plan.name);
        return true;
      case "full":
        Dialog.alert(`${plan.name} is full`, `A group holds at most ${LINK_MAX_MEMBERS} threads.`);
        return false;
    }
    const result = await submitLink(threadRef, {
      plan: plan.plan,
      linkId: plan.kind === "add" ? plan.linkId : null,
      name: plan.name,
      ownPurpose: plan.kind === "create" ? plan.ownPurpose : "",
    });
    if (result._tag === "Interrupted") return false;
    if (result._tag === "Failure") {
      Dialog.alert("Could not link", result.message);
      return false;
    }
    return true;
  };
}
