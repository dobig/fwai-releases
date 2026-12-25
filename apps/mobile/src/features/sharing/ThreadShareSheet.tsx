import { useAtomValue } from "@effect/atom-react";
import {
  describeShareDetail,
  shareQuickPicks,
  shareTargetLabel,
  shareWaitsForOrgOwner,
} from "@t3tools/client-runtime/sharing/share-targets";
import { isNotOrganizationMemberError } from "@t3tools/client-runtime/sharing/organization-directory";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ScopedThreadRef,
  ThreadShare,
  ThreadShareLinkExpiry,
  ThreadShareLinkMode,
  ThreadShareRole,
  ThreadShareTarget,
} from "@t3tools/contracts";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import type { FwaiGatewayOrganizationMember } from "@t3tools/shared/fwaiGateway";
import { threadInviteUrl } from "@t3tools/shared/threadInvites";
import { type ReactNode, useEffect, useState } from "react";
import { Platform, ScrollView, Share, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { useQuietThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { canShareWithGuestAtom, useCanShareThread } from "../../state/sharing";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  signedInFwaiUserId,
  useFwaiAccount,
  useOrganizationDirectory,
  useOrganizationState,
} from "../cloud/fwaiAccount";
import { useThreadGuestShare } from "../threads/ThreadGuestShareBar";
import { ShareListRow, ShareRowAction, type ShareRowLeading } from "./ShareListRow";
import { closeThreadShareSheet, threadShareSheetThreadAtom } from "./threadShareSheetState";
import { FwaiChatBotShareGate } from "../../fwai/chat/chatBotThread";

const SEARCH_DELAY_MS = 200;
const MEMBER_PAGE_SIZE = 20;

const errorMessage = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

/** The failure to show for a command result, or null when it succeeded or was interrupted. */
function failureMessage(result: AtomCommandResult<unknown, unknown>, fallback: string) {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  return errorMessage(squashAtomCommandFailure(result), fallback);
}

export function ThreadShareSheetHost() {
  const threadRef = useAtomValue(threadShareSheetThreadAtom);
  if (threadRef === null) return null;
  return (
    <FwaiChatBotShareGate threadRef={threadRef} onClose={closeThreadShareSheet}>
      <ThreadShareSheet
        key={`${threadRef.environmentId}:${threadRef.threadId}`}
        threadRef={threadRef}
        onClose={closeThreadShareSheet}
      />
    </FwaiChatBotShareGate>
  );
}

export function shareLeading(share: ThreadShare): ShareRowLeading {
  switch (share.target.kind) {
    case "account":
      return { kind: "colleague", userId: share.target.id, name: share.target.label };
    case "project":
      return { kind: "symbol", name: "folder" };
    case "organization":
      return { kind: "symbol", name: "globe" };
    case "link":
      return { kind: "symbol", name: "link" };
  }
}

type MembersResult =
  | { readonly status: "ready"; readonly members: ReadonlyArray<FwaiGatewayOrganizationMember> }
  | { readonly status: "failed"; readonly message: string };

function ThreadShareSheet(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const { threadRef } = props;
  const insets = useSafeAreaInsets();
  const shell = useQuietThreadShell(threadRef);
  const directory = useOrganizationDirectory();
  const organization = useOrganizationState();
  const signedInUserId = signedInFwaiUserId(useFwaiAccount());
  const canShare = useCanShareThread(threadRef.environmentId);
  const canShareWithGuest = useAtomValue(canShareWithGuestAtom(threadRef.environmentId));
  const activeGuestShare = useThreadGuestShare(threadRef);
  const listShares = useAtomCommand(serverEnvironment.listThreadShares, { reportFailure: false });
  const grantShare = useAtomCommand(serverEnvironment.grantThreadShare, { reportFailure: false });
  const revokeShare = useAtomCommand(serverEnvironment.revokeThreadShare, {
    reportFailure: false,
  });
  const decideShare = useAtomCommand(serverEnvironment.decideThreadShare, {
    reportFailure: false,
  });
  const createLink = useAtomCommand(serverEnvironment.createThreadShareLink, {
    reportFailure: false,
  });
  const createGuestShare = useAtomCommand(serverEnvironment.createGuestShare, {
    reportFailure: false,
  });

  const [role, setRole] = useState<ThreadShareRole>("collaborator");
  const [requireApproval, setRequireApproval] = useState(true);
  const [linkMode, setLinkMode] = useState<ThreadShareLinkMode>("single");
  const [linkExpiry, setLinkExpiry] = useState<ThreadShareLinkExpiry>("7d");
  const [createdLink, setCreatedLink] = useState<string | null>(null);
  const [guestLink, setGuestLink] = useState<string | null>(null);
  const [shares, setShares] = useState<ReadonlyArray<ThreadShare>>([]);
  const [query, setQuery] = useState("");
  // Tagged with the query it answers, so a new query reads as loading until its answer arrives.
  const [members, setMembers] = useState<{
    readonly query: string;
    readonly result: MembersResult;
  } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const organizationReady = organization.status === "ready";
  const shareCount = shell?.shareCount ?? 0;
  const proposedShareCount = shell?.proposedShareCount ?? 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the thread's shares from its environment
  useEffect(() => {
    let active = true;
    void listShares({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }).then((result) => {
      if (!active) return;
      if (result._tag === "Success") setShares(result.value.shares);
      else setActionError(failureMessage(result, "Could not read the shares."));
    });
    return () => {
      active = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The shell carries only share counts, so a share changed elsewhere reads the list again.
  }, [listShares, threadRef.environmentId, threadRef.threadId, shareCount, proposedShareCount]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- searches the gateway's members directory as the query settles
  useEffect(() => {
    if (directory === null || !organizationReady) return;
    let active = true;
    const timer = setTimeout(
      () => {
        directory
          .searchMembers({ ...(query.trim() ? { q: query.trim() } : {}), limit: MEMBER_PAGE_SIZE })
          .then(
            (page) => {
              if (active) setMembers({ query, result: { status: "ready", members: page.members } });
            },
            (error: unknown) => {
              if (!active) return;
              setMembers({
                query,
                result: isNotOrganizationMemberError(error)
                  ? { status: "ready", members: [] }
                  : {
                      status: "failed",
                      message: errorMessage(error, "Could not search your organization."),
                    },
              });
            },
          );
      },
      query === "" ? 0 : SEARCH_DELAY_MS,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [directory, organizationReady, query]);

  const run = async <A extends { readonly shares: ReadonlyArray<ThreadShare> }>(
    key: string,
    action: () => Promise<AtomCommandResult<A, unknown>>,
    fallback: string,
  ): Promise<A | null> => {
    setBusyKey(key);
    setActionError(null);
    const result = await action();
    setBusyKey(null);
    if (result._tag === "Success") {
      setShares(result.value.shares);
      return result.value;
    }
    setActionError(failureMessage(result, fallback));
    return null;
  };

  const roleInput = { role, ...(role === "collaborator" ? { requireApproval } : {}) };

  const grant = (target: ThreadShareTarget) =>
    void run(
      `${target.kind}:${target.id}`,
      () =>
        grantShare({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, target, ...roleInput },
        }),
      "Could not share the thread.",
    );

  const revoke = (share: ThreadShare, removeJoined = false) =>
    void run(
      share.id,
      () =>
        revokeShare({
          environmentId: threadRef.environmentId,
          input: {
            threadId: threadRef.threadId,
            shareId: share.id,
            ...(removeJoined ? { removeJoined } : {}),
          },
        }),
      "Could not stop sharing.",
    );

  const decide = (share: ThreadShare, approve: boolean) =>
    void run(
      share.id,
      () =>
        decideShare({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, shareId: share.id, approve },
        }),
      "Could not record the decision.",
    );

  const makeLink = async () => {
    const created = await run(
      "link",
      () =>
        createLink({
          environmentId: threadRef.environmentId,
          input: {
            threadId: threadRef.threadId,
            mode: linkMode,
            expiresIn: linkExpiry,
            ...roleInput,
          },
        }),
      "Could not create the link.",
    );
    if (created !== null) setCreatedLink(threadInviteUrl(DEFAULT_HOSTED_APP_URL, created.token));
  };

  const makeGuestLink = async () => {
    setBusyKey("guest");
    setActionError(null);
    const result = await createGuestShare({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    setBusyKey(null);
    if (result._tag === "Success") setGuestLink(result.value.url);
    else setActionError(failureMessage(result, "Could not create a guest link."));
  };

  const busy = busyKey !== null;
  const picks = organization.status === "ready" ? shareQuickPicks(organization.response) : null;
  const visibleMembers =
    members?.query === query && members.result.status === "ready"
      ? members.result.members.filter((member) => member.user_id !== signedInUserId)
      : null;
  const membersError =
    members?.query === query && members.result.status === "failed" ? members.result.message : null;

  const targetAction = (target: ThreadShareTarget, label: string) => {
    const shared = shares.some(
      (share) => share.target.kind === target.kind && share.target.id === target.id,
    );
    return (
      <ShareRowAction
        label={shared ? "Shared" : "Share"}
        accessibilityLabel={shared ? `Shared with ${label}` : `Share with ${label}`}
        disabled={!canShare || shared || busy}
        onPress={() => grant(target)}
      />
    );
  };

  return (
    <Sheet title="Share thread" onClose={props.onClose}>
      <ScrollView
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
        contentContainerClassName="gap-5 px-5 pt-3"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 16 }}
      >
        <Text textRole="footnote" className="text-foreground-muted">
          People you share with open this thread in their own fwai until you settle it. It keeps
          running on this computer, so they cannot use it while this computer is offline.
        </Text>

        {!canShare ? (
          <Text textRole="footnote" className="text-foreground-muted">
            This session cannot share threads.
          </Text>
        ) : null}

        <View className="gap-2">
          <SegmentedControl
            options={[
              { value: "collaborator", label: "Can send messages" },
              { value: "viewer", label: "Can view" },
            ]}
            selected={role}
            onSelect={setRole}
          />
          {role === "collaborator" ? (
            <ListSection>
              <ListToggleRow
                label="Commands and file changes need my approval"
                value={requireApproval}
                onValueChange={setRequireApproval}
              />
            </ListSection>
          ) : null}
        </View>

        <SheetGroup title="Invite link">
          <SegmentedControl
            size="compact"
            options={[
              { value: "single", label: "One person" },
              { value: "multi", label: "Anyone with the link" },
            ]}
            selected={linkMode}
            onSelect={setLinkMode}
          />
          <SegmentedControl
            size="compact"
            options={[
              { value: "1d", label: "1 day" },
              { value: "7d", label: "7 days" },
              { value: "30d", label: "30 days" },
            ]}
            selected={linkExpiry}
            onSelect={setLinkExpiry}
          />
          <Button
            label="Create link"
            icon="link"
            disabled={!canShare || busy}
            loading={busyKey === "link"}
            onPress={() => void makeLink()}
          />
          {createdLink !== null ? <CreatedLink url={createdLink} target="invite link" /> : null}
        </SheetGroup>

        {canShareWithGuest ? (
          <SheetGroup
            title="Guest link"
            description={
              guestLink !== null
                ? "The guest sees the thread as you do, including command output and the agent's reasoning. Each message they send waits for you."
                : activeGuestShare !== null
                  ? "A new link ends the current one."
                  : "The link works once and expires in 24 hours."
            }
          >
            {guestLink !== null ? (
              <CreatedLink url={guestLink} target="guest link" />
            ) : (
              <Button
                label="Create guest link"
                icon="person.badge.plus"
                disabled={busy}
                loading={busyKey === "guest"}
                onPress={() => void makeGuestLink()}
              />
            )}
          </SheetGroup>
        ) : null}

        {directory === null ? (
          <Text textRole="footnote" className="text-danger-foreground">
            Sign in to your fwai account to share.
          </Text>
        ) : organization.status === "failed" ? (
          <Text textRole="footnote" className="text-danger-foreground">
            {organization.message}
          </Text>
        ) : organization.status === "ready" ? (
          <>
            <SheetGroup title="Colleagues">
              <TextInput
                accessibilityLabel="Search colleagues by username"
                placeholder="Search colleagues by username"
                placeholderTextColorClassName="accent-foreground-muted"
                autoCapitalize="none"
                autoCorrect={false}
                value={query}
                onChangeText={setQuery}
                className="rounded-full border border-input-border bg-input px-4 py-2.5 text-base text-foreground"
              />
              <ListSection>
                {visibleMembers === null && membersError === null ? (
                  <Text textRole="footnote" className="px-4 py-3 text-foreground-muted">
                    Searching…
                  </Text>
                ) : null}
                {visibleMembers?.map((member, index) => (
                  <ShareListRow
                    key={member.user_id}
                    leading={{ kind: "colleague", userId: member.user_id, name: member.username }}
                    label={member.username}
                    separated={index > 0}
                  >
                    {targetAction(
                      { kind: "account", id: member.user_id, label: member.username },
                      member.username,
                    )}
                  </ShareListRow>
                ))}
                {visibleMembers?.length === 0 ? (
                  <Text textRole="footnote" className="px-4 py-3 text-foreground-muted">
                    No colleagues found.
                  </Text>
                ) : null}
                {membersError !== null ? (
                  <Text textRole="footnote" className="px-4 py-3 text-danger-foreground">
                    {membersError}
                  </Text>
                ) : null}
              </ListSection>
            </SheetGroup>

            {picks !== null && (picks.projects.length > 0 || picks.organization !== null) ? (
              <SheetGroup title="Projects and organization">
                <ListSection>
                  {picks.projects.map((project, index) => (
                    <ShareListRow
                      key={project.id}
                      leading={{ kind: "symbol", name: "folder" }}
                      label={`Project ${project.label}`}
                      separated={index > 0}
                    >
                      {targetAction(project, `project ${project.label}`)}
                    </ShareListRow>
                  ))}
                  {picks.organization !== null ? (
                    <ShareListRow
                      leading={{ kind: "symbol", name: "globe" }}
                      label={`Everyone in ${picks.organization.label}`}
                      detail={
                        shareWaitsForOrgOwner(picks.role, "organization")
                          ? "An organization owner approves"
                          : null
                      }
                      separated={picks.projects.length > 0}
                    >
                      {targetAction(picks.organization, `everyone in ${picks.organization.label}`)}
                    </ShareListRow>
                  ) : null}
                </ListSection>
              </SheetGroup>
            ) : null}
          </>
        ) : null}

        {shares.length > 0 ? (
          <SheetGroup title="Shared with">
            <ListSection>
              {shares.map((share, index) => (
                <ShareRow
                  key={share.id}
                  share={share}
                  separated={index > 0}
                  joinedCount={shares.filter((item) => item.viaShareId === share.id).length}
                  disabled={!canShare || busy}
                  onRevoke={(removeJoined) => revoke(share, removeJoined)}
                  onDecide={(approve) => decide(share, approve)}
                />
              ))}
            </ListSection>
          </SheetGroup>
        ) : null}

        {actionError !== null ? (
          <Text accessibilityRole="alert" textRole="footnote" className="text-danger-foreground">
            {actionError}
          </Text>
        ) : null}
      </ScrollView>
    </Sheet>
  );
}

function SheetGroup(props: {
  readonly title: string;
  readonly description?: string;
  readonly children: ReactNode;
}) {
  return (
    <View className="gap-2">
      <Text textRole="footnote" className="px-1 font-t3-medium text-foreground-muted">
        {props.title}
      </Text>
      {props.description ? (
        <Text textRole="footnote" className="px-1 text-foreground-muted">
          {props.description}
        </Text>
      ) : null}
      {props.children}
    </View>
  );
}

function CreatedLink(props: { readonly url: string; readonly target: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <View className="gap-2">
      <Text
        selectable
        textRole="footnote"
        className="rounded-xl bg-grouped-card px-4 py-3 text-foreground"
        accessibilityLabel={`${props.target}: ${props.url}`}
      >
        {props.url}
      </Text>
      <View className="flex-row gap-2">
        <Button
          label={copied ? "Copied" : "Copy"}
          icon="doc.on.doc"
          onPress={() =>
            void tryCopyTextWithHaptic(props.url, { target: props.target }).then(setCopied)
          }
        />
        <Button
          label="Share"
          icon="square.and.arrow.up"
          onPress={() => void Share.share({ message: props.url })}
        />
      </View>
    </View>
  );
}

const shareDetail = (share: ThreadShare) =>
  describeShareDetail(share, new Date().toISOString(), (expiresAt) =>
    new Date(expiresAt).toLocaleDateString(),
  );

/** One current share with its state and the actions it allows, as web's share dialog lists it. */
export function ShareRow(props: {
  readonly share: ThreadShare;
  /** People who joined through this share, when it is an invite link. */
  readonly joinedCount: number;
  readonly separated?: boolean;
  readonly disabled: boolean;
  /** `removeJoined`: also remove everyone who joined through this link. */
  readonly onRevoke: (removeJoined: boolean) => void;
  /** Approves or rejects a share an agent proposed. */
  readonly onDecide: (approve: boolean) => void;
}) {
  const { share, disabled } = props;
  const label = shareTargetLabel(share);
  return (
    <ShareListRow
      leading={shareLeading(share)}
      label={label}
      detail={shareDetail(share)}
      separated={props.separated}
    >
      {share.status === "proposed" ? (
        <>
          <ShareRowAction
            label="Reject"
            accessibilityLabel={`Reject sharing with ${label}`}
            disabled={disabled}
            onPress={() => props.onDecide(false)}
          />
          <ShareRowAction
            label="Approve"
            accessibilityLabel={`Approve sharing with ${label}`}
            disabled={disabled}
            onPress={() => props.onDecide(true)}
          />
        </>
      ) : share.target.kind === "link" && props.joinedCount > 0 ? (
        <>
          <ShareRowAction
            label="Revoke"
            accessibilityLabel={`Revoke ${label}`}
            tone="danger"
            disabled={disabled}
            onPress={() => props.onRevoke(false)}
          />
          <ShareRowAction
            label={`Remove ${props.joinedCount}`}
            accessibilityLabel={`Revoke ${label} and remove ${props.joinedCount}`}
            tone="danger"
            disabled={disabled}
            onPress={() => props.onRevoke(true)}
          />
        </>
      ) : (
        <ShareRowAction
          label={share.status === "pending_approval" ? "Cancel" : "Revoke"}
          accessibilityLabel={`Stop sharing with ${label}`}
          tone="danger"
          disabled={disabled}
          onPress={() => props.onRevoke(false)}
        />
      )}
    </ShareListRow>
  );
}
