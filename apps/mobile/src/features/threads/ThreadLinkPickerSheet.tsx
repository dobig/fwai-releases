import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  defaultLinkGroupName,
  defaultLinkPurpose,
  defaultOwnLinkPurpose,
  type LinkCandidate,
  linkCandidateKey,
  linkCandidates,
  linkConfirmPlan,
  LINK_NAME_MAX_LENGTH,
  LINK_PURPOSE_MAX_LENGTH,
} from "@t3tools/client-runtime/link-groups";
import { EnvironmentId, LINK_MAX_MEMBERS, ThreadId } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { Platform, ScrollView, TextInput, View, type TextInputInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SearchField } from "../../components/ui/SearchField";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useProjects, useThreadShells } from "../../state/entities";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { serverEnvironment } from "../../state/server";
import { sharedThreads } from "../../state/sharing";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadProjection } from "../../state/use-thread-detail";
import { useColleagueName } from "../cloud/fwaiAccount";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import {
  type ThreadLinkPickerParams,
  useAccountEnvironments,
  useLinkGroupsSnapshot,
  useLinkOwnerName,
  useLinkThreadsSubmit,
} from "./thread-links";

type Selection = ReadonlyMap<
  string,
  { readonly candidate: LinkCandidate; readonly purpose: string | null }
>;

const NEW_GROUP = "new";
const INPUT_CLASS_NAME = "rounded-xl bg-subtle px-3 py-2.5 font-sans text-sm text-foreground";

/** "Link with…": pick threads to link with this one, into a new group or one it can join. */
export function ThreadLinkPickerSheet({ route }: StaticScreenProps<ThreadLinkPickerParams>) {
  const params = route.params;
  const environmentId = EnvironmentId.make(params.environmentId);
  const threadId = ThreadId.make(params.threadId);
  const threadRef = { environmentId, threadId };
  const { layout } = useAdaptiveWorkspaceLayout();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const shells = useThreadShells();
  const projects = useProjects();
  const projection = useThreadProjection(threadRef)?.projection ?? null;
  const snapshot = useLinkGroupsSnapshot(environmentId);
  const accountEnvironments = useAccountEnvironments();
  const shared = useAtomValue(sharedThreads.stateValueAtom).threads;
  const ownerName = useLinkOwnerName();
  const canCreate = useAtomValue(serverEnvironment.createLinkGroup.permissionAtom(environmentId));
  const canAddMember = useAtomValue(serverEnvironment.setLinkMember.permissionAtom(environmentId));
  const canShare = useAtomValue(serverEnvironment.grantThreadShare.permissionAtom(environmentId));
  const submitLink = useLinkThreadsSubmit();
  const refreshShared = useAtomCommand(sharedThreads.refresh, { reportFailure: false });
  const refreshEnvironments = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- remote candidates come from the relay; read them fresh when the sheet opens
  useEffect(() => {
    void refreshShared();
    void refreshEnvironments();
  }, [refreshShared, refreshEnvironments]);

  const current = shells.find(
    (thread) => thread.environmentId === environmentId && thread.id === threadId,
  );
  const currentKey = linkCandidateKey(threadRef);
  const [groupChoice, setGroupChoice] = useState<string>(params.linkId ?? NEW_GROUP);
  // Purpose null: not edited, so a member keeps its own and a new one gets the default.
  const [selected, setSelected] = useState<Selection>(new Map());
  // The thread `/link` named is checked once the candidates that hold it have loaded.
  const [preselectPending, setPreselectPending] = useState(params.preselect !== undefined);
  const allGroups = snapshot?.groups ?? [];
  const targetGroup = allGroups.find((group) => group.linkId === groupChoice) ?? null;
  const memberPurposes = new Map(
    (targetGroup?.members ?? []).map((member) => [linkCandidateKey(member), member.purpose]),
  );
  const groups = allGroups
    .filter(
      (group) =>
        group.linkId === groupChoice ||
        group.members.some(
          (member) =>
            linkCandidateKey(member) === currentKey || selected.has(linkCandidateKey(member)),
        ),
    )
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const joining = targetGroup !== null && !memberPurposes.has(currentKey);
  const candidates = linkCandidates({
    current: threadRef,
    shells,
    accountEnvironments,
    sharedThreads: shared,
    projects,
    ...(targetGroup === null
      ? {}
      : {
          exclude: targetGroup.members.filter((member) => !selected.has(linkCandidateKey(member))),
        }),
  });
  if (preselectPending) {
    const preselect = candidates.find(
      (candidate) => linkCandidateKey(candidate.ref) === params.preselect,
    );
    if (preselect !== undefined) {
      setPreselectPending(false);
      setSelected(
        new Map([
          [
            linkCandidateKey(preselect.ref),
            { candidate: preselect, purpose: params.purpose ?? null },
          ],
        ]),
      );
    }
  }
  const [name, setName] = useState<string | null>(params.groupName ?? null);
  const [editedOwnPurpose, setOwnPurpose] = useState<string | null>(params.ownPurpose ?? null);
  const ownPurpose =
    editedOwnPurpose ?? memberPurposes.get(currentKey) ?? defaultOwnLinkPurpose(current, projects);
  const editsOwnPurpose = targetGroup === null || joining || editedOwnPurpose !== null;
  const [requireApproval, setRequireApproval] = useState(true);
  const [query, setQuery] = useState("");
  const searchRef = useRef<TextInputInstance>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const groupName = name ?? defaultLinkGroupName(current?.title);
  const normalizedQuery = query.trim().toLowerCase();
  const visible = candidates.filter(
    (candidate) =>
      selected.has(linkCandidateKey(candidate.ref)) ||
      normalizedQuery === "" ||
      candidate.title.toLowerCase().includes(normalizedQuery),
  );
  const purposeOf = (candidate: LinkCandidate, purpose: string | null) =>
    purpose ?? memberPurposes.get(linkCandidateKey(candidate.ref)) ?? defaultLinkPurpose(candidate);
  const adding = [...selected.keys()].filter((key) => !memberPurposes.has(key)).length;
  const capacity = LINK_MAX_MEMBERS - (targetGroup?.members.length ?? 1) - (joining ? 1 : 0);
  const full = adding >= capacity;
  const confirmPlan = linkConfirmPlan({
    current: threadRef,
    currentShares: projection?.thread.shares ?? [],
    selected: [...selected.values()].map(({ candidate, purpose }) => ({
      candidate,
      purpose: purposeOf(candidate, purpose),
    })),
    requireApproval,
    ownerName,
  });
  // A member left as it was is only selected for its share back; setting it again changes nothing.
  const unchanged = new Set(
    [...selected]
      .filter(([key, entry]) => entry.purpose === null && memberPurposes.has(key))
      .map(([key]) => key),
  );
  const plan = {
    grants: confirmPlan.grants,
    members: [
      ...(targetGroup !== null && editsOwnPurpose ? [{ threadId, purpose: ownPurpose }] : []),
      ...confirmPlan.members.filter(
        (member) =>
          !unchanged.has(
            linkCandidateKey({
              environmentId: member.environmentId ?? environmentId,
              threadId: member.threadId,
            }),
          ),
      ),
    ],
  };
  const needsShare = plan.grants.length > 0;
  const allowed = targetGroup === null ? canCreate : canAddMember;
  const action = targetGroup === null ? "link" : adding > 0 ? "add" : joining ? "join" : "save";
  const canSubmit =
    allowed &&
    (!needsShare || canShare) &&
    !creating &&
    adding <= capacity &&
    (targetGroup === null
      ? selected.size > 0 && groupName.trim() !== ""
      : plan.members.length > 0 || needsShare);

  const toggle = (candidate: LinkCandidate) => {
    setSelected((previous) => {
      const next = new Map(previous);
      const key = linkCandidateKey(candidate.ref);
      if (next.has(key)) next.delete(key);
      else if (!full) next.set(key, { candidate, purpose: null });
      return next;
    });
  };
  const setPurpose = (candidate: LinkCandidate, purpose: string) => {
    setSelected((previous) =>
      new Map(previous).set(linkCandidateKey(candidate.ref), { candidate, purpose }),
    );
  };

  const confirm = async () => {
    if (!canSubmit) return;
    setCreating(true);
    setError(null);
    const result = await submitLink(threadRef, {
      plan,
      linkId: targetGroup?.linkId ?? null,
      name: groupName,
      ownPurpose,
    });
    setCreating(false);
    if (result._tag === "Interrupted") return;
    if (result._tag === "Failure") {
      setError(result.message);
      return;
    }
    navigation.goBack();
  };

  const sharedNames = [...new Set(plan.grants.map((grant) => grant.target.label))].join(", ");
  const confirmLabel = creating
    ? "Linking…"
    : {
        link: needsShare ? "Share and link" : "Link threads",
        add: needsShare ? "Share and add" : "Add threads",
        join: needsShare ? "Share and join" : "Join group",
        save: "Save",
      }[action];
  const currentTitle = current?.title.trim() || "this thread";

  const content = (
    <ScrollView
      className="flex-1"
      keyboardShouldPersistTaps="handled"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="gap-6 px-4 pt-2"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      <Text className="px-2 text-sm text-foreground-muted">
        Agents in linked threads hand each other tasks. Say what each thread owns, so its peers know
        what to send it.
      </Text>
      {groups.length === 0 ? null : (
        <ListSection title="Group">
          {[{ linkId: NEW_GROUP, name: "New group" }, ...groups].map((group, index) => (
            <ListChoiceRow
              key={group.linkId}
              label={group.name}
              selected={groupChoice === group.linkId}
              separated={index > 0}
              onPress={() => {
                setGroupChoice(group.linkId);
                setSelected(new Map());
              }}
            />
          ))}
        </ListSection>
      )}
      {targetGroup !== null ? null : (
        <ListSection title="Group name">
          <View className="p-3">
            <TextInput
              accessibilityLabel="Group name"
              value={groupName}
              maxLength={LINK_NAME_MAX_LENGTH}
              onChangeText={setName}
              className={INPUT_CLASS_NAME}
            />
          </View>
        </ListSection>
      )}
      {editsOwnPurpose ? (
        <ListSection title={`What does ${currentTitle} own?`}>
          <View className="p-3">
            <TextInput
              accessibilityLabel={`What ${currentTitle} owns`}
              value={ownPurpose}
              placeholder="The repo, area or job it owns"
              maxLength={LINK_PURPOSE_MAX_LENGTH}
              onChangeText={setOwnPurpose}
              className={INPUT_CLASS_NAME}
            />
          </View>
        </ListSection>
      ) : null}
      <View className="gap-2">
        <SearchField
          inputRef={searchRef}
          accessibilityLabel="Search threads"
          clearAccessibilityLabel="Clear search"
          placeholder="Search threads"
          value={query}
          onChangeText={setQuery}
        />
        <ListSection title={`Threads to link (${adding}/${Math.max(capacity, 0)})`}>
          {visible.length === 0 ? (
            <Text className="px-4 py-3 text-sm text-foreground-muted">
              {candidates.length === 0 ? "There are no threads to link." : "No threads match."}
            </Text>
          ) : (
            visible.map((candidate, index) => {
              const key = linkCandidateKey(candidate.ref);
              const entry = selected.get(key);
              return (
                <View key={key}>
                  <CandidateRow
                    candidate={candidate}
                    selected={entry !== undefined}
                    disabled={entry === undefined && full}
                    isFirst={index === 0}
                    isLast={index === visible.length - 1 && entry === undefined}
                    onPress={() => toggle(candidate)}
                  />
                  {entry === undefined ? null : (
                    <View className="px-3 pb-3">
                      <TextInput
                        accessibilityLabel={`What ${candidate.title} owns`}
                        value={purposeOf(candidate, entry.purpose)}
                        placeholder="The repo, area or job it owns"
                        maxLength={LINK_PURPOSE_MAX_LENGTH}
                        onChangeText={(value) => setPurpose(candidate, value)}
                        className={INPUT_CLASS_NAME}
                      />
                    </View>
                  )}
                </View>
              );
            })
          )}
        </ListSection>
      </View>
      {needsShare ? (
        <ListSection
          footer={
            canShare
              ? `Linking shares ${currentTitle} with ${sharedNames} as a collaborator, so their agents can send it tasks.`
              : "You cannot share threads in this environment."
          }
        >
          <ListToggleRow
            label="Commands and file changes need my approval"
            value={requireApproval}
            onValueChange={setRequireApproval}
          />
        </ListSection>
      ) : null}
      {error === null ? null : (
        <Text accessibilityRole="alert" className="px-2 text-sm text-danger-foreground">
          {error}
        </Text>
      )}
    </ScrollView>
  );

  const confirmAction = {
    label: confirmLabel,
    onPress: () => void confirm(),
    disabled: !canSubmit,
    loading: creating,
  };

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title="Link with…"
        onCancel={() => navigation.goBack()}
        dismissDisabled={creating}
        confirm={confirmAction}
      />
      <ScreenContent insetHorizontal={layout.usesSplitView}>{content}</ScreenContent>
    </View>
  );
}

function CandidateRow(props: {
  readonly candidate: LinkCandidate;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly isFirst: boolean;
  readonly isLast: boolean;
  readonly onPress: () => void;
}) {
  const { candidate } = props;
  if (candidate.kind === "shared") {
    return <SharedCandidateRow {...props} ownerSub={candidate.ownerSub} />;
  }
  return (
    <SelectionRow
      role="checkbox"
      title={candidate.title}
      {...(candidate.kind === "local"
        ? {}
        : {
            subtitle: `${candidate.environmentLabel}${candidate.online ? "" : " · Offline"}`,
          })}
      selected={props.selected}
      disabled={props.disabled}
      isFirst={props.isFirst}
      isLast={props.isLast}
      onPress={props.onPress}
    />
  );
}

/** Where a colleague's thread runs: its owner's name. */
function SharedCandidateRow(
  props: Parameters<typeof CandidateRow>[0] & { readonly ownerSub: string },
) {
  const owner = useColleagueName(props.ownerSub);
  return (
    <SelectionRow
      role="checkbox"
      title={props.candidate.title}
      subtitle={
        props.candidate.kind === "shared" && !props.candidate.online ? `${owner} · Offline` : owner
      }
      selected={props.selected}
      disabled={props.disabled}
      isFirst={props.isFirst}
      isLast={props.isLast}
      onPress={props.onPress}
    />
  );
}
