import { useAtomValue } from "@effect/atom-react";
import {
  defaultOwnLinkPurpose,
  linkCandidateKey,
  linkCandidates,
  linkGroupSuggestions,
  linkGroupsOfEither,
  linkSuggestions,
} from "@t3tools/client-runtime/link-groups";
import { linkCommandStage, parseLinkCommand } from "@t3tools/client-runtime/link-command";
import { parseAskCommand } from "@t3tools/client-runtime/sharing/personal-agent";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  PersonalAgentAskOrigin,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import type { FwaiGatewayOrganizationMember } from "@t3tools/shared/fwaiGateway";
import { Atom } from "effect/reactivity";
import { useEffect, useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { useProjects, useThreadShells } from "../../state/entities";
import { personalAgent } from "../../state/personalAgent";
import { useDebouncedValue } from "../../state/queries";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { serverEnvironment } from "../../state/server";
import { sharedThreads, useIsSharedEnvironment } from "../../state/sharing";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadProjection } from "../../state/use-thread-detail";
import {
  signedInFwaiUserId,
  useFwaiAccount,
  useOrganizationDirectory,
  useOrganizationState,
} from "../cloud/fwaiAccount";
import type { ComposerCommandItem } from "./ComposerCommandPopover";
import { parseComposerLinkCommand, type MobileComposerTrigger } from "./composer-team-trigger";
import {
  useAccountEnvironments,
  useLinkGroupsSnapshot,
  useLinkOwnerName,
  useRunLinkCommand,
} from "./thread-links";

const SEARCH_DELAY_MS = 150;
const SEARCH_LIMIT = 20;
const NO_MEMBERS: ReadonlyArray<FwaiGatewayOrganizationMember> = [];
const NOT_PERMITTED = Atom.make(false);

type AskTargetItem = Extract<ComposerCommandItem, { type: "ask-target" }>;
type LinkTargetItem = Extract<ComposerCommandItem, { type: "link-target" }>;
type LinkGroupItem = Extract<ComposerCommandItem, { type: "link-group" }>;

const errorMessage = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

/**
 * `/ask <username> <request>` and `/link <thread>`, as on web: their pickers, whether the composer
 * offers them, and running one instead of sending it to the agent. Neither is offered in a draft
 * or in a thread someone shared with this account.
 */
export function useComposerTeamCommands(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly trigger: MobileComposerTrigger | null;
  /** Where a reply opens a new thread if this one never starts or is gone. */
  readonly askOrigin: PersonalAgentAskOrigin | null;
}) {
  const { environmentId, threadId, trigger, askOrigin } = input;
  const threadRef: ScopedThreadRef | null =
    environmentId === null || threadId === null ? null : { environmentId, threadId };
  const isShared = useIsSharedEnvironment(environmentId);
  const canAsk = useAtomValue(
    environmentId === null
      ? NOT_PERMITTED
      : serverEnvironment.askPersonalAgent.permissionAtom(environmentId),
  );
  const canCreateLink = useAtomValue(
    environmentId === null
      ? NOT_PERMITTED
      : serverEnvironment.createLinkGroup.permissionAtom(environmentId),
  );
  const canAddLinkMember = useAtomValue(
    environmentId === null
      ? NOT_PERMITTED
      : serverEnvironment.setLinkMember.permissionAtom(environmentId),
  );
  const directory = useOrganizationDirectory();
  const organization = useOrganizationState();
  const signedInUserId = signedInFwaiUserId(useFwaiAccount());
  const shells = useThreadShells();
  const projects = useProjects();
  const current =
    threadRef === null
      ? null
      : (shells.find(
          (thread) => thread.environmentId === threadRef.environmentId && thread.id === threadId,
        ) ?? null);

  const askAvailable =
    threadRef !== null &&
    !isShared &&
    canAsk &&
    directory !== null &&
    organization.status === "ready";
  const linkAvailable =
    current !== null &&
    !isShared &&
    current.lineage.relationshipToParent !== "subagent" &&
    (canCreateLink || canAddLinkMember);
  const askActive = askAvailable && trigger?.kind === "ask-target";
  const linkActive = linkAvailable && trigger?.kind === "link-target";

  // `/ask`: prefix search in the gateway's directory, then ask the relay who has an agent.
  const askQuery = askActive ? trigger.query.trim().replace(/^@/u, "") : null;
  const debouncedAskQuery = useDebouncedValue(askQuery, SEARCH_DELAY_MS);
  const [askSearch, setAskSearch] = useState<{
    readonly query: string | null;
    readonly members: ReadonlyArray<FwaiGatewayOrganizationMember>;
    readonly askable: ReadonlySet<string>;
  }>({ query: null, members: NO_MEMBERS, askable: new Set() });
  const availability = useAtomCommand(personalAgent.availability, { reportFailure: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prefix search in the gateway's directory, then ask the relay who has an agent
  useEffect(() => {
    if (directory === null || debouncedAskQuery === null) return;
    let live = true;
    void (async () => {
      const page = await directory
        .searchMembers({
          ...(debouncedAskQuery === "" ? {} : { q: debouncedAskQuery }),
          limit: SEARCH_LIMIT,
        })
        .catch(() => null);
      const members = (page?.members ?? NO_MEMBERS).filter(
        (member) => member.user_id !== signedInUserId,
      );
      const result = await availability(members.map((member) => member.user_id));
      if (!live) return;
      setAskSearch({
        query: debouncedAskQuery,
        members,
        askable: new Set(result._tag === "Success" ? result.value : []),
      });
    })();
    return () => {
      live = false;
    };
  }, [directory, debouncedAskQuery, signedInUserId, availability]);

  // `/link`: the thread's shares and groups are only read while the command is typed.
  const linkProjection = useThreadProjection({
    environmentId: linkActive ? environmentId : null,
    threadId: linkActive ? threadId : null,
  });
  const shares = (linkProjection === null ? null : linkProjection.projection.thread.shares) ?? [];
  const groups = useLinkGroupsSnapshot(linkActive ? environmentId : null)?.groups ?? [];
  const accountEnvironments = useAccountEnvironments();
  const shared = useAtomValue(sharedThreads.stateValueAtom).threads;
  const candidates =
    threadRef === null
      ? []
      : linkCandidates({
          current: threadRef,
          shells,
          accountEnvironments,
          sharedThreads: shared,
          projects,
        });
  const ownerName = useLinkOwnerName();
  const refreshShared = useAtomCommand(sharedThreads.refresh, { reportFailure: false });
  const refreshEnvironments = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- remote link candidates come from the relay; read them fresh when /link is typed, as the sheet does
  useEffect(() => {
    if (!linkActive) return;
    void refreshShared();
    void refreshEnvironments();
  }, [linkActive, refreshShared, refreshEnvironments]);

  // The last suggestion picked, so `/link` on one of two same-titled threads keeps the one chosen.
  const pickedRef = useRef<AskTargetItem | LinkTargetItem | null>(null);
  const isPicked = (candidate: (typeof candidates)[number]) => {
    const picked = pickedRef.current;
    return (
      picked?.type === "link-target" &&
      linkCandidateKey(picked.candidate.ref) === linkCandidateKey(candidate.ref)
    );
  };
  const linkStage = linkActive ? linkCommandStage(trigger.query, candidates) : null;
  const linkTarget =
    linkActive && linkStage?.kind === "group"
      ? parseLinkCommand(trigger.query, candidates).target
      : null;
  const sharedGroupName = (candidate: (typeof candidates)[number]) =>
    threadRef === null
      ? undefined
      : groups.find(
          (group) =>
            group.members.some(
              (member) => linkCandidateKey(member) === linkCandidateKey(threadRef),
            ) &&
            group.members.some(
              (member) => linkCandidateKey(member) === linkCandidateKey(candidate.ref),
            ),
        )?.name;

  const items: ComposerCommandItem[] = askActive
    ? askSearch.members.map((member): AskTargetItem => ({
        id: `ask-target:${member.user_id}`,
        type: "ask-target",
        accountId: member.user_id,
        label: member.username,
        description: askSearch.askable.has(member.user_id)
          ? "Has a personal agent"
          : "Unavailable: no agent",
      }))
    : linkStage?.kind === "thread"
      ? linkSuggestions(candidates, linkStage.query).map((candidate): LinkTargetItem => ({
          id: `link-target:${linkCandidateKey(candidate.ref)}`,
          type: "link-target",
          candidate,
          label: candidate.title,
          description:
            sharedGroupName(candidate) ??
            (candidate.kind === "local"
              ? "This environment"
              : `${
                  candidate.kind === "shared"
                    ? (ownerName(candidate.ownerSub) ?? "A colleague")
                    : candidate.environmentLabel
                }${candidate.online ? "" : " · offline"}`),
        }))
      : linkStage?.kind === "group" && threadRef !== null && trigger !== null
        ? linkGroupSuggestions(
            linkTarget === null ? [] : linkGroupsOfEither(groups, threadRef, linkTarget.ref),
            linkStage.query,
          ).map((group): LinkGroupItem => ({
            id: `link-group:${group.linkId}`,
            type: "link-group",
            label: group.name,
            description: `${group.members.length} threads`,
            replaceFrom: trigger.rangeStart + linkStage.start,
          }))
        : [];

  const emptyState = askActive
    ? `No one in your organization matches "${trigger.query.trim()}".`
    : linkStage?.kind === "details"
      ? "Optional: its purpose, own: this thread's purpose, group: a group name"
      : linkStage?.kind === "group"
        ? linkStage.query.trim() === ""
          ? "Type a group name"
          : `New group "${linkStage.query.trim()}"`
        : linkActive
          ? candidates.length === 0
            ? "There are no threads to link."
            : "No threads match."
          : null;

  const ask = useAtomCommand(serverEnvironment.askPersonalAgent, { reportFailure: false });
  const runAsk = async (username: string, body: string): Promise<boolean> => {
    if (threadRef === null || directory === null) return false;
    if (username === "" || body === "") {
      Dialog.alert(
        username === "" ? "Name a colleague to ask" : `What do you want to ask ${username}?`,
        "Type /ask, a colleague's username, then your request.",
      );
      return false;
    }
    const picked = pickedRef.current;
    let accountId =
      picked?.type === "ask-target" && picked.label === username ? picked.accountId : null;
    if (accountId === null) {
      const page = await directory
        .searchMembers({ q: username, limit: SEARCH_LIMIT })
        .catch(() => null);
      accountId =
        page?.members.find((member) => member.username.toLowerCase() === username.toLowerCase())
          ?.user_id ?? null;
    }
    if (accountId === null) {
      Dialog.alert(`No one named "${username}" in your organization`);
      return false;
    }
    const result = await ask({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        toAccountId: accountId,
        body,
        ...(askOrigin === null ? {} : { origin: askOrigin }),
      },
    });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return false;
      Dialog.alert(
        `Could not ask ${username}'s agent`,
        errorMessage(squashAtomCommandFailure(result), "Try again."),
      );
      return false;
    }
    return true;
  };

  const runLinkCommand = useRunLinkCommand();
  const runLink = async (args: string): Promise<boolean> => {
    if (threadRef === null) return false;
    const command = parseLinkCommand(args, candidates, isPicked);
    const candidate = command.target;
    if (candidate === null) {
      const name = command.targetName;
      Dialog.alert(
        name === "" ? "Name a thread to link" : `No thread named "${name}" to link`,
        "Type /link and pick one of the suggested threads.",
      );
      return false;
    }
    return runLinkCommand(threadRef, {
      candidate,
      currentTitle: current?.title,
      currentPurpose: defaultOwnLinkPurpose(current, projects),
      currentShares: shares,
      groups,
      ownerName,
      command: {
        purpose: command.purpose,
        ownPurpose: command.ownPurpose,
        groupName: command.group,
      },
    });
  };

  return {
    askAvailable,
    linkAvailable,
    /** Drops an `/ask` or `/link` picker the composer does not offer here. */
    allowsTrigger: (candidate: MobileComposerTrigger | null) =>
      candidate === null ||
      ((candidate.kind !== "ask-target" || askAvailable) &&
        (candidate.kind !== "link-target" || linkAvailable)),
    items,
    isLoading: askActive && askSearch.query !== askQuery,
    emptyState,
    rememberPick: (item: AskTargetItem | LinkTargetItem) => {
      pickedRef.current = item;
    },
    /**
     * Runs the message as `/ask` or `/link`, or returns null when it is neither (or not offered).
     * Resolves to whether the composer should clear: errors keep the text to correct.
     */
    run: (prompt: string): Promise<boolean> | null => {
      if (askAvailable) {
        const command = parseAskCommand(prompt);
        if (command !== null) return runAsk(command.username, command.body);
      }
      if (linkAvailable) {
        const args = parseComposerLinkCommand(prompt);
        if (args !== null) return runLink(args);
      }
      return null;
    },
  };
}
