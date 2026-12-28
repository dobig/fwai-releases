import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  LINK_MAX_MEMBERS,
  type LinkGroup,
  type LinkGroupId,
  type ScopedThreadRef,
  type ThreadShare,
  ThreadShareError,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { AsyncResult } from "effect/reactivity";

import { failureCopy } from "~/fwai/knownCopy";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "../ui/toast";
import {
  type LinkCandidate,
  type LinkCommandInput,
  type LinkConfirmPlan,
  type LinkGroupChoice,
  linkCommandPlan,
} from "@t3tools/client-runtime/link-groups";
import { useGT, useMessages } from "gt-react";
import { openLinkGroupChoiceDialog, openLinkThreadsDialog } from "./linkGroupsDialogState";

const isThreadShareError = Schema.is(ThreadShareError);
const isDuplicateShare = (error: unknown) =>
  isThreadShareError(error) && error.reason === "duplicate";

export type LinkThreadsSubmitResult =
  | { readonly _tag: "Success" }
  /** The command was interrupted; nothing to report. */
  | { readonly _tag: "Interrupted" }
  /** The server's message, or a fallback when it gave none. */
  | { readonly _tag: "Failure"; readonly message: string };

/**
 * Carries out a link the person confirmed: the reverse shares first (a colleague's tasks to this
 * thread need them), then a new group or the members added to an existing one. The picker and
 * `/link` both go through here.
 */
export function useLinkThreadsSubmit() {
  const m = useMessages();
  const gt = useGT();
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
        : { _tag: "Failure", message: failureCopy(squashAtomCommandFailure(result), m, fallback) };

    for (const grant of input.plan.grants) {
      const shared = await grantThreadShare({
        environmentId: threadRef.environmentId,
        input: grant,
      });
      // A share the caller did not know about (the detail was not loaded) is kept as it is.
      if (shared._tag === "Failure" && !isDuplicateShare(squashAtomCommandFailure(shared))) {
        return fail(
          shared,
          gt`Could not share this thread with ${{ target: grant.target.label }}.`,
        );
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
      if (result._tag === "Failure") return fail(result, gt`Could not link the threads.`);
      return { _tag: "Success" };
    }
    for (const member of input.plan.members) {
      const result = await setLinkMember({
        environmentId: threadRef.environmentId,
        input: { linkId: input.linkId, ...member },
      });
      if (result._tag === "Failure") return fail(result, gt`Could not add the threads.`);
    }
    return { _tag: "Success" };
  };
}

/**
 * Runs `/link <thread>` once the candidate is known: asks which group when the two threads' groups
 * are several, hands a share back to the picker, or links directly. Resolves to whether it went
 * through (or handed over to a dialog), so the composer knows to clear.
 */
export function useRunLinkCommand() {
  const gt = useGT();
  const submitLink = useLinkThreadsSubmit();
  return async (
    threadRef: ScopedThreadRef,
    input: {
      readonly candidate: LinkCandidate;
      readonly currentTitle: string | undefined;
      readonly currentPurpose?: string;
      readonly currentShares: ReadonlyArray<ThreadShare>;
      /** The environment's groups. */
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
        openLinkGroupChoiceDialog({ threadRef, candidate, command });
        return true;
      case "confirm":
        openLinkThreadsDialog(threadRef, { linkId: plan.linkId, preselect: candidate, command });
        return true;
      case "linked":
        toastManager.add({
          type: "info",
          title: gt`Already linked with ${{ title: candidate.title }}`,
          description: plan.name,
        });
        return true;
      case "full":
        toastManager.add({
          type: "error",
          title: gt`${{ group: plan.name }} is full`,
          description: gt`A group holds at most ${{ count: LINK_MAX_MEMBERS }} threads.`,
        });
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
      toastManager.add({ type: "error", title: gt`Could not link`, description: result.message });
      return false;
    }
    toastManager.add({
      type: "success",
      title:
        plan.kind === "create"
          ? gt`Threads linked`
          : plan.addsCandidate
            ? gt`Added ${{ title: candidate.title }}`
            : plan.addsCurrent
              ? gt`Added this thread`
              : gt`Purpose updated`,
      description: plan.name,
    });
    return true;
  };
}
