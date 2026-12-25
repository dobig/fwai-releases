// fwai: the "Add AI" sheet: a name, one of the account's own environments with fwai
// Connect on, and a new or existing thread; that environment registers the AI with the relay.
import { useAtomValue } from "@effect/atom-react";
import {
  StackActions,
  type StaticScreenProps,
  useFocusEffect,
  useNavigation,
  useRoute,
} from "@react-navigation/native";
import {
  CHAT_BOT_COPY,
  CHAT_BOT_GRANT_COPY,
  CHAT_BOT_ADD_PICKER_COPY,
  CHAT_COPY,
  chatBindFailureText,
  chatBotBoundThreadIds,
  chatBotCeilingAddsText,
  chatBotCeilingCopy,
  chatBotGrantCeilingAdds,
  chatBotGrantDraft,
  chatBotGrantDraftWithoutUnconfirmed,
  chatBotGrantWriteOf,
  chatBotNewGrantBase,
  chatBotPolicyOfWrite,
  chatBotRiskNoteText,
  chatGroupAccess,
  chatBotCopy,
  type ChatBotProjectChoice,
  chatBotThreadRowDetail,
  chatExternalCount,
  resolveChatBotProjectChoice,
} from "@t3tools/client-runtime/state/chat";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type ChatConversationSummary,
  type EnvironmentId,
  type FwaiChatBotBindErrorReason,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, type TextInputInstance, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { Notice } from "../../components/ui/Notice";
import { SearchField } from "../../components/ui/SearchField";
import { useAgentEnvironments } from "../../features/personalAgent/personalAgentActions";
import { chatBotsState, chat } from "../../state/chat";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { startProjectHandBack } from "../fwaiProjectHandBack";
import { useChatBotProjects, useChatBotThreads } from "./chatAddBotPickers";
import { useChatSelfId, useExternalCheck } from "./chatPeople";
import { useMachineCeiling } from "./ChatBotCeiling";
import { useChatBotNewThreadModel } from "./ChatBotModel";
import { ChatBotGrantEditor, ChatBotMentionPolicyField } from "./ChatBotGrantEditor";
import { ChatBotInstructionsEditor } from "./ChatBotInstructions";
import { bumpBotEnvironment } from "./chatBots";
import { ChatSheet } from "./ChatSheet";

/** Past this many rows a list offers a search field. */
const SEARCH_FROM = 8;

function EnvironmentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly selected: boolean;
  readonly separated: boolean;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  const state = useAtomValue(chatBotsState.stateAtom(props.environmentId));
  return (
    <ListChoiceRow
      label={props.label}
      {...(state !== null && !state.tunnel ? { description: m(CHAT_BOT_COPY.noTunnel) } : {})}
      selected={props.selected}
      separated={props.separated}
      onPress={props.onPress}
    />
  );
}

function AddBot(props: {
  readonly summary: ChatConversationSummary;
  readonly environments: ReturnType<typeof useAgentEnvironments>;
}) {
  const m = useMessages();
  const navigation = useNavigation();
  const route = useRoute();
  const isExternal = useExternalCheck();
  const selfId = useChatSelfId();
  const bind = useAtomCommand(serverEnvironment.bindChatBot, { reportFailure: false });
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [instructionsPublic, setInstructionsPublic] = useState(true);
  const [environmentId, setEnvironmentId] = useState<EnvironmentId>(
    props.environments[0]!.environmentId,
  );
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [projectChoice, setProjectChoice] = useState<ChatBotProjectChoice | null>(null);
  // A project "Add project" handed back, until it reaches this device.
  const [handedBack, setHandedBack] = useState<ProjectId | null>(null);
  const [projectQuery, setProjectQuery] = useState("");
  const [threadChoice, setThreadChoice] = useState<ThreadId | null>(null);
  const [threadQuery, setThreadQuery] = useState("");
  const projectSearchRef = useRef<TextInputInstance | null>(null);
  const threadSearchRef = useRef<TextInputInstance | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const groupCap = useAtomValue(chat.groupAtom(props.summary.id)).botCap;
  // An environment of the owner's, so its ceiling can be read and added to.
  const machine = useMachineCeiling(environmentId, true);
  const ceilingLoading = machine.ceiling === undefined;
  const grantBase = chatBotNewGrantBase(
    chatGroupAccess(props.summary, selfId),
    groupCap,
    machine.ceiling ?? null,
  );
  const [grantDraft, setGrantDraft] = useState(() => chatBotGrantDraft(grantBase));
  const others = props.summary.members.filter(
    (member) => member.state === "active" && member.userId !== selfId,
  );
  const botState = useAtomValue(chatBotsState.stateAtom(environmentId));
  const tunnel = botState?.tunnel === true;
  const projects = useChatBotProjects(
    environmentId,
    projectQuery,
    projectChoice?.kind === "project" ? projectChoice.projectId : null,
  );
  if (handedBack !== null && projects.projectIds.has(handedBack)) setHandedBack(null);
  const project = resolveChatBotProjectChoice(projectChoice, projects, handedBack);
  const projectId = project?.kind === "project" ? project.projectId : null;
  const newThreadModel = useChatBotNewThreadModel(route.key, environmentId, projectId);
  const bound = chatBotBoundThreadIds(botState?.bots ?? [], props.summary.id);
  const threads = useChatBotThreads({
    environmentId,
    boundThreadIds: bound,
    choice: threadChoice,
    query: threadQuery,
    active: mode === "existing",
  });
  const threadId = threads.chosen?.id ?? null;
  const releaseHandBack = useRef<(() => void) | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the add-project hand-back when the sheet goes, so a later project reaches nobody
  useEffect(() => () => releaseHandBack.current?.(), []);
  // Back on top, the add-project flow is over however it ended; a later one is not this sheet's.
  useFocusEffect(
    useCallback(() => {
      releaseHandBack.current?.();
      releaseHandBack.current = null;
    }, []),
  );
  const addProject = () => {
    releaseHandBack.current?.();
    releaseHandBack.current = startProjectHandBack({
      routeKey: route.key,
      environmentId,
      onProject: (projectId) => {
        setMode("new");
        setProjectQuery("");
        setProjectChoice({ kind: "project", projectId });
        setHandedBack(projectId);
      },
    });
    navigation.dispatch(StackActions.push("AddProject", { environmentId }));
  };
  const external = chatExternalCount(props.summary.members, selfId, isExternal);
  const ceilingAdds = chatBotGrantCeilingAdds(grantDraft, grantBase);
  const ready =
    name.trim().length > 0 &&
    tunnel &&
    !ceilingLoading &&
    (mode === "new" ? project !== null : threadId !== null);
  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    let newProjectId: ProjectId | null = null;
    if (mode === "new" && project !== null) {
      if (project.kind === "project") {
        newProjectId = project.projectId;
      } else {
        const scratch = await openScratch({ environmentId, input: {} });
        if (scratch._tag === "Failure") {
          setBusy(false);
          setError(chatBindFailureText("failed", m));
          return;
        }
        newProjectId = scratch.value.id;
      }
    }
    const write = chatBotGrantWriteOf(grantDraft, grantBase);
    const result = await bind({
      environmentId,
      input: {
        conversationId: props.summary.id,
        name: name.trim(),
        thread:
          mode === "new"
            ? {
                kind: "new",
                projectId: newProjectId!,
                ...(newThreadModel.explicit === null
                  ? {}
                  : { modelSelection: newThreadModel.explicit }),
              }
            : { kind: "existing", threadId: threadId! },
        ...(instructions.trim().length === 0 ? {} : { instructions: instructions.trim() }),
        ...(instructionsPublic ? {} : { instructionsPublic: false }),
        policy: chatBotPolicyOfWrite(write.policy, write.grant),
        grant: write.grant,
        ...(write.confirmHighRisk.length === 0 ? {} : { confirmHighRisk: write.confirmHighRisk }),
        ...(write.ceilingAdd === null ? {} : { machineCeilingAdd: write.ceilingAdd }),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result) as { readonly reason?: unknown };
      setError(
        chatBindFailureText(
          typeof failure?.reason === "string"
            ? (failure.reason as FwaiChatBotBindErrorReason)
            : "failed",
          m,
        ),
      );
      return;
    }
    bumpBotEnvironment(environmentId);
    if (write.ceilingAdd !== null) void machine.refresh();
    navigation.goBack();
  };
  const noProject = m(CHAT_BOT_ADD_PICKER_COPY.noProject);
  const showNoProject =
    projects.scratchAvailable &&
    (projectQuery.trim().length === 0 ||
      noProject.toLocaleLowerCase().includes(projectQuery.trim().toLocaleLowerCase()));
  const untitled = m(CHAT_BOT_ADD_PICKER_COPY.untitled);
  return (
    <ChatSheet
      title={m(CHAT_BOT_COPY.addAiTitle)}
      subtitle={chatBotCopy.addDetail(props.summary.title ?? m(CHAT_COPY.group), m)}
      onClose={() => navigation.goBack()}
      confirm={{
        label: m(
          busy
            ? CHAT_BOT_COPY.adding
            : ceilingAdds === null
              ? CHAT_BOT_COPY.add
              : CHAT_BOT_GRANT_COPY.addAddingToCeiling,
        ),
        onPress: () => void submit(),
        disabled: !ready || busy,
        loading: busy,
      }}
    >
      <ListSection title={m(CHAT_BOT_COPY.aiName)}>
        <View className="bg-grouped-card px-4 py-1">
          <TextInput
            accessibilityLabel={m(CHAT_BOT_COPY.aiName)}
            placeholder={m(CHAT_BOT_COPY.aiNamePlaceholder)}
            placeholderTextColorClassName="accent-foreground-muted"
            maxLength={40}
            autoCorrect={false}
            value={name}
            onChangeText={setName}
            className="min-h-11 border-0 bg-transparent py-2.5 text-base text-foreground"
          />
        </View>
      </ListSection>
      <ChatBotInstructionsEditor
        value={instructions}
        onChange={setInstructions}
        visible={instructionsPublic}
        onVisibleChange={setInstructionsPublic}
      />
      <ListSection
        title={m(CHAT_BOT_COPY.runsOn)}
        {...(botState !== null && !tunnel ? { footer: m(CHAT_BOT_COPY.noTunnelHint) } : {})}
      >
        {props.environments.map((environment, index) => (
          <EnvironmentRow
            key={environment.environmentId}
            environmentId={environment.environmentId}
            label={environment.label}
            selected={environment.environmentId === environmentId}
            separated={index > 0}
            onPress={() => {
              setEnvironmentId(environment.environmentId);
              setProjectChoice(null);
              setHandedBack(null);
              setProjectQuery("");
              setThreadChoice(null);
              setThreadQuery("");
              // MCP servers are each environment's own, and so is what ★ adds confirmed.
              setGrantDraft((draft) =>
                chatBotGrantDraftWithoutUnconfirmed(
                  { ...draft, mcpServers: [], confirmed: [] },
                  grantBase,
                ),
              );
            }}
          />
        ))}
      </ListSection>
      <ListSection
        title={m(CHAT_BOT_COPY.thread)}
        {...(mode === "existing" ? { footer: m(CHAT_BOT_COPY.existingThreadDetail) } : {})}
      >
        <ListChoiceRow
          label={m(CHAT_BOT_COPY.newThread)}
          selected={mode === "new"}
          onPress={() => setMode("new")}
        />
        <ListChoiceRow
          label={m(CHAT_BOT_COPY.existingThread)}
          selected={mode === "existing"}
          separated
          onPress={() => setMode("existing")}
        />
      </ListSection>
      {mode === "new" ? (
        <View className="gap-2">
          {projects.all.length > SEARCH_FROM ? (
            <SearchField
              inputRef={projectSearchRef}
              autoFocus={false}
              accessibilityLabel={m(CHAT_BOT_ADD_PICKER_COPY.searchProjects)}
              clearAccessibilityLabel={m(CHAT_COPY.clearSearch)}
              placeholder={m(CHAT_BOT_ADD_PICKER_COPY.searchProjects)}
              value={projectQuery}
              onChangeText={setProjectQuery}
            />
          ) : null}
          <ListSection title={m(CHAT_BOT_COPY.project)}>
            {showNoProject ? (
              <ListChoiceRow
                label={noProject}
                leading={<RowSymbol name="text.bubble" />}
                selected={project?.kind === "scratch"}
                onPress={() => setProjectChoice({ kind: "scratch" })}
              />
            ) : null}
            {projects.listed.map((scope, index) => (
              <ListChoiceRow
                key={scope.key}
                label={scope.title}
                leading={
                  <ProjectFavicon
                    environmentId={scope.representative.environmentId}
                    faviconPath={scope.representative.faviconPath}
                    projectIcon={scope.representative.projectIcon}
                    size={20}
                    projectTitle={scope.representative.title}
                    workspaceRoot={scope.representative.workspaceRoot}
                    fallbackProjects={groupIconFallbacks(scope.projects, scope.representative)}
                  />
                }
                selected={project?.kind === "project" && project.projectId === scope.target.id}
                separated={showNoProject || index > 0}
                onPress={() => setProjectChoice({ kind: "project", projectId: scope.target.id })}
              />
            ))}
            {project?.kind === "project" && !projects.projectIds.has(project.projectId) ? (
              <ListChoiceRow
                label={m(CHAT_BOT_ADD_PICKER_COPY.loading)}
                selected
                separated
                onPress={() => {}}
              />
            ) : null}
            <View className="border-t border-border-subtle">
              <ListRow
                label={m(CHAT_BOT_ADD_PICKER_COPY.addProject)}
                leading={<RowSymbol name="folder.badge.plus" />}
                onPress={addProject}
              />
            </View>
          </ListSection>
          {newThreadModel.label === null ? null : (
            <ListSection title={m(CHAT_BOT_COPY.model)}>
              <ListRow
                label={newThreadModel.label}
                disabled={busy}
                onPress={() =>
                  navigation.dispatch(
                    StackActions.push("ChatBotModelPicker", {
                      kind: "new",
                      environmentId,
                      projectId,
                      pickKey: route.key,
                    }),
                  )
                }
              />
            </ListSection>
          )}
        </View>
      ) : (
        <View className="gap-2">
          {threads.all.length > SEARCH_FROM || threads.more ? (
            <SearchField
              inputRef={threadSearchRef}
              autoFocus={false}
              accessibilityLabel={m(CHAT_BOT_ADD_PICKER_COPY.searchThreads)}
              clearAccessibilityLabel={m(CHAT_COPY.clearSearch)}
              placeholder={m(CHAT_BOT_ADD_PICKER_COPY.searchThreads)}
              value={threadQuery}
              onChangeText={setThreadQuery}
            />
          ) : null}
          {threads.shown.length === 0 && !threads.more ? (
            <Text textRole="footnote" className="px-2 pt-2 text-center text-foreground-muted">
              {m(
                threadQuery.trim().length === 0
                  ? CHAT_BOT_COPY.noThreads
                  : CHAT_BOT_ADD_PICKER_COPY.noMatchingThreads,
              )}
            </Text>
          ) : (
            <ListSection>
              {threads.shown.map(({ thread, blocked }, index) => {
                return (
                  <ListChoiceRow
                    key={thread.id}
                    label={thread.title.trim() || untitled}
                    description={chatBotThreadRowDetail(
                      projects.threadProjectTitle(thread.projectId),
                      blocked,
                      m,
                    )}
                    disabled={blocked !== null}
                    selected={thread.id === threadId}
                    separated={index > 0}
                    onPress={() => setThreadChoice(thread.id)}
                  />
                );
              })}
              {threads.more || threads.failed ? (
                <View className={threads.shown.length > 0 ? "border-t border-border-subtle" : ""}>
                  <ListActionRow
                    label={m(
                      threads.failed
                        ? CHAT_BOT_ADD_PICKER_COPY.retry
                        : CHAT_BOT_ADD_PICKER_COPY.showMore,
                    )}
                    loading={threads.loading}
                    onPress={threads.showMore}
                  />
                </View>
              ) : null}
            </ListSection>
          )}
        </View>
      )}
      <ChatBotMentionPolicyField
        policy={grantDraft}
        members={others}
        disabled={busy}
        onChange={(change) => setGrantDraft((draft) => ({ ...draft, ...change }))}
      />
      <View className="gap-3">
        <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
          {m(CHAT_BOT_GRANT_COPY.permissions)}
        </Text>
        {ceilingLoading ? (
          <Text textRole="footnote" className="px-2 text-foreground-muted">
            {m(CHAT_BOT_GRANT_COPY.loading)}
          </Text>
        ) : (
          <ChatBotGrantEditor
            draft={grantDraft}
            base={grantBase}
            environmentId={environmentId}
            onChange={setGrantDraft}
            disabled={busy}
          />
        )}
      </View>
      <Notice
        icon="exclamationmark.triangle"
        message={`${chatBotRiskNoteText(grantDraft.runtimeMode, m)}${external > 0 ? `\n${chatBotCopy.externalMembers(external, m)}` : ""}`}
      />
      {ceilingAdds === null ? null : (
        <Notice
          icon="exclamationmark.triangle"
          message={chatBotCeilingCopy.addsOnAdd(
            props.environments.find((environment) => environment.environmentId === environmentId)
              ?.label || environmentId,
            chatBotCeilingAddsText(ceilingAdds, m),
            m,
          )}
        />
      )}
      {error !== null ? (
        <Text textRole="footnote" className="px-2 text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </ChatSheet>
  );
}

function RowSymbol(props: { readonly name: "text.bubble" | "folder.badge.plus" }) {
  return (
    <SymbolView
      name={props.name}
      size={Platform.OS === "android" ? 22 : 18}
      tintColorClassName="accent-icon-muted"
      type="monochrome"
    />
  );
}

/** `ChatAddBot`: add an AI to a group from one of the account's own environments. */
export function ChatAddBotSheet(props: StaticScreenProps<{ readonly conversationId: string }>) {
  const m = useMessages();
  const navigation = useNavigation();
  const environments = useAgentEnvironments();
  const summary = useAtomValue(chat.conversationAtom(props.route.params.conversationId));
  if (summary === null || summary.kind !== "group" || environments.length === 0) {
    return (
      <ChatSheet title={m(CHAT_BOT_COPY.addAiTitle)} onClose={() => navigation.goBack()}>
        <Text textRole="footnote" className="pt-6 text-center text-foreground-muted">
          {m(summary === null ? CHAT_COPY.conversationMissing : CHAT_BOT_COPY.noOwnEnvironment)}
        </Text>
      </ChatSheet>
    );
  }
  return <AddBot summary={summary} environments={environments} />;
}
