// fwai: the Focus tab (dobig/fwai_code#682), an experiment in dev and Preview builds: every task's
// pending decisions on one screen. One list, top to bottom: projects with something pending, the
// decisions oldest first, then finished tasks; one input at the bottom sends to a named target.
import { useAtomValue } from "@effect/atom-react";
import {
  focusProjectTargets,
  resolveFocusTarget,
  type FocusTarget,
} from "@t3tools/client-runtime/fwai/focus/focusTarget";
import type {
  FocusApprovalCard,
  FocusDecision,
} from "@t3tools/client-runtime/fwai/focus/focusDecisions";
import type { FocusBatchDecision } from "@t3tools/client-runtime/fwai/focus/focusBatch";
import type { FocusSnapshot } from "@t3tools/client-runtime/fwai/focus/focusAtoms";
import { focusLastSentence } from "@t3tools/client-runtime/fwai/focus/focusClassify";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type {
  ProviderApprovalDecision,
  RuntimeRequestId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useIsFocused } from "@react-navigation/native";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { use, useEffect, useState } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { useSuppressAndroidHomeFab } from "../../features/home/FabScrollContext";
import { useThreadUndoNotice } from "../../features/home/thread-undo-notice";
import { useAndroidWorkspaceRoot } from "../../features/layout/workspace/AndroidWorkspaceTabsProvider";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../../features/layout/workspace/WorkspaceTabsContext";
import { useSelectWorkspaceDetail } from "../../features/layout/workspace/useSelectWorkspaceDetail";
import { useAndroidFloatingTabs } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { SettingsScreen } from "../../features/settings/components/SettingsScreen";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  createFocusResponder,
  focusFailureMessage,
  focusRespondToApproval,
  focusRespondToUserInput,
} from "./focusActions";
import { FocusGroupCard, FocusApprovalSingle, FocusChoiceCard, FocusTaskRow } from "./focusCards";
import { FocusComposer, type FocusReceipt } from "./FocusComposer";
import { FWAI_FOCUS_TAB_LABEL } from "./focusCopy";
import {
  focusDirectChoice,
  focusIncludedEntries,
  focusProjectChips,
  focusProjectKey,
  focusRequestKey,
  scopeFocusDecisions,
  type FocusProjectFilter,
} from "./focusRows";
import { useFocusModel, type FocusModel, type FocusPermissions } from "./focusState";
import { useFocusSettle, type FocusSettleFailure } from "./useFocusSettle";

export function FwaiFocusTab() {
  const m = useMessages();
  const model = useFocusModel();
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const selected = useWorkspaceTabsSelector((state) => state.selectedTab === "focus") ?? true;
  // Android's New thread button would cover the input that owns the bottom of this tab.
  useSuppressAndroidHomeFab(tabActive && selected);
  // A pushed Thread, or Android's Settings over Home, hides the tab while it stays selected.
  const screenFocused = useIsFocused();
  const settingsOpen = useAndroidWorkspaceRoot()?.settingsOpen === true;
  const shown = tabActive && selected && screenFocused && !settingsOpen;
  return (
    <SettingsScreen title={m(FWAI_FOCUS_TAB_LABEL)} workspaceRoot>
      {model === null ? null : <FocusScreen model={model} foreground={shown} />}
    </SettingsScreen>
  );
}

/** Request details are read only while the tab is in front; iOS keeps a visited tab mounted. */
function useFocusForeground(model: FocusModel, foreground: boolean) {
  const { foregroundAtom } = model.atoms;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the tab's visibility is native; Focus holds detail subscriptions only while it shows
  useEffect(() => {
    appAtomRegistry.set(foregroundAtom, foreground);
    return () => appAtomRegistry.set(foregroundAtom, false);
  }, [foreground, foregroundAtom]);
}

type FocusOutcome = { readonly key: string; readonly error: string | null };

const sameRef = (a: ScopedThreadRef, b: ScopedThreadRef) => threadKey(a) === threadKey(b);

function FocusScreen(props: { readonly model: FocusModel; readonly foreground: boolean }) {
  const { model } = props;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  // Above the floating tab dock while the keyboard is down; on the keyboard once it is up.
  // Android's Material bottom bar sits in the layout, below this screen, so it needs no clearance.
  const workspaceClearance = useWorkspaceTabControls()?.bottomClearance ?? 0;
  const floatingTabs = useAndroidFloatingTabs();
  const inFlowTabBar = Platform.OS === "android" && !floatingTabs;
  const bottomGap = Math.max(insets.bottom + 8, inFlowTabBar ? 0 : workspaceClearance);
  const barOverlap = useBarOverlap();
  const selectDetail = useSelectWorkspaceDetail();
  useFocusForeground(model, props.foreground);
  const snapshot = useAtomValue(model.snapshotAtom);
  const permissions = useAtomValue(model.permissionsAtom);
  const projects = useAtomValue(model.projectsAtom);
  const environments = useAtomValue(model.environmentsAtom);
  const projectTargets = focusProjectTargets(projects, environments);

  const [filter, setFilter] = useState<FocusProjectFilter | null>(null);
  const [target, setTargetState] = useState<FocusTarget | null>(null);
  const [newTask, setNewTask] = useState(false);
  const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set());
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(() => new Set());
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [receipt, setReceipt] = useState<FocusReceipt | null>(null);
  const [composerHeight, setComposerHeight] = useState(0);
  const [responder] = useState(() => createFocusResponder(model));

  const setTarget = (next: FocusTarget | null) => {
    setTargetState(next);
    setNewTask(false);
  };
  const openThread = (ref: ScopedThreadRef) =>
    selectDetail({
      name: "Thread",
      params: { environmentId: String(ref.environmentId), threadId: String(ref.threadId) },
    });
  const failedText = gt`Could not answer. Try again.`;
  const toggleKeys = (keys: ReadonlyArray<string>, add: boolean, into: typeof setBusy) =>
    into((current) => {
      const next = new Set(current);
      for (const key of keys) {
        if (add) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  const record = (outcomes: ReadonlyArray<FocusOutcome>) => {
    setAnswered((current) => {
      const next = new Set(current);
      for (const outcome of outcomes) if (outcome.error === null) next.add(outcome.key);
      return next;
    });
    setErrors((current) => {
      const next = new Map(current);
      for (const outcome of outcomes) {
        if (outcome.error === null) next.delete(outcome.key);
        else next.set(outcome.key, outcome.error);
      }
      return next;
    });
  };

  const allow = async (
    busyKey: string,
    entries: ReadonlyArray<FocusApprovalCard>,
    decision: FocusBatchDecision,
  ) => {
    toggleKeys([busyKey], true, setBusy);
    const results = await responder.run(
      entries.map((entry) => ({ ref: entry.ref, requestId: entry.approval.requestId })),
      decision,
    );
    record(
      results.flatMap(({ target: request, outcome }): ReadonlyArray<FocusOutcome> =>
        outcome === "answered" || outcome === "gone"
          ? [{ key: focusRequestKey(request.ref, request.requestId), error: null }]
          : outcome === "failed"
            ? [
                {
                  key: focusRequestKey(request.ref, request.requestId),
                  error: responder.failure(request) ?? failedText,
                },
              ]
            : [],
      ),
    );
    toggleKeys([busyKey], false, setBusy);
  };
  const respondSingle = async (
    ref: ScopedThreadRef,
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => {
    const key = focusRequestKey(ref, requestId);
    toggleKeys([key], true, setBusy);
    const result = await focusRespondToApproval(model, ref, requestId, decision);
    record([
      {
        key,
        error: result._tag === "Success" ? null : (focusFailureMessage(result) ?? failedText),
      },
    ]);
    toggleKeys([key], false, setBusy);
    return result;
  };
  const answer = async (
    ref: ScopedThreadRef,
    requestId: RuntimeRequestId,
    questionId: string,
    value: string,
  ) => {
    const key = focusRequestKey(ref, requestId);
    toggleKeys([key], true, setBusy);
    const result = await focusRespondToUserInput(model, ref, requestId, { [questionId]: value });
    record([
      {
        key,
        error: result._tag === "Success" ? null : (focusFailureMessage(result) ?? failedText),
      },
    ]);
    toggleKeys([key], false, setBusy);
  };

  const decisions = scopeFocusDecisions(snapshot.decisions, filter, answered);
  const groups = decisions.flatMap((decision) =>
    decision.kind === "approvalGroup" ? [decision.group] : [],
  );
  const allEntries = focusIncludedEntries(groups, excluded);
  const replyTo = (task: ScopedThreadRef) =>
    permissions.messageable.has(threadKey(task))
      ? () => setTarget({ kind: "task", ref: task })
      : undefined;
  const resolution = resolveFocusTarget(target, {
    tasks: snapshot.tasks,
    projects,
    environments,
  });
  const targetLabel =
    target === null
      ? null
      : target.kind === "task"
        ? (snapshot.tasks.find((task) => sameRef(task.ref, target.ref))?.title ?? null)
        : (projectTargets.find(
            (candidate) => focusProjectKey(candidate) === focusProjectKey(target),
          )?.title ?? null);
  const targetProject =
    target?.kind === "project"
      ? (projects.find(
          (project) =>
            project.environmentId === target.environmentId && project.id === target.projectId,
        ) ?? null)
      : null;

  const renderDecision = (decision: FocusDecision) => {
    switch (decision.kind) {
      case "approvalGroup":
        return (
          <FocusGroupCard
            key={decision.key}
            group={decision.group}
            busy={busy.has(decision.key) || busy.has("all")}
            errors={errors}
            excluded={excluded}
            onToggle={(entryKey, included) => toggleKeys([entryKey], !included, setExcluded)}
            onAllow={(entries, choice) => void allow(decision.key, entries, choice)}
          />
        );
      case "approval": {
        const { card } = decision;
        const key = focusRequestKey(card.ref, card.approval.requestId);
        // An approval this account cannot answer only opens the thread.
        if (!card.access.canRespond) {
          return (
            <FocusTaskRow
              key={decision.key}
              attention={card.attention}
              onOpen={() => openThread(card.ref)}
            />
          );
        }
        return (
          <FocusApprovalSingle
            key={decision.key}
            card={card}
            responding={busy.has(key)}
            error={errors.get(key) ?? null}
            onRespond={respondSingle}
            onReply={replyTo(card.attention.task.ref)}
          />
        );
      }
      case "question": {
        const { attention, userInput } = decision;
        const question = decision.counted ? focusDirectChoice(userInput) : null;
        const key = focusRequestKey(attention.asker, userInput.requestId);
        if (question === null) {
          return (
            <FocusTaskRow
              key={decision.key}
              attention={attention}
              question={userInput.questions[0]?.header ?? ""}
              answerable={decision.counted}
              onOpen={() => openThread(attention.asker)}
            />
          );
        }
        return (
          <FocusChoiceCard
            key={decision.key}
            attention={attention}
            userInput={userInput}
            question={question}
            busy={busy.has(key)}
            error={errors.get(key) ?? null}
            onAnswer={(value) =>
              void answer(attention.asker, userInput.requestId, question.id, value)
            }
            onReply={replyTo(attention.task.ref)}
          />
        );
      }
      case "summary":
      case "task":
        return (
          <FocusTaskRow
            key={decision.key}
            attention={decision.attention}
            onOpen={() => openThread(decision.attention.asker)}
            onReply={replyTo(decision.attention.task.ref)}
          />
        );
    }
  };

  return (
    <View className="flex-1">
      {/* Pinned under the header: a sticky scroll child would stick behind the translucent bar. */}
      <View style={{ paddingTop: barOverlap }}>
        <ProjectStrip
          snapshot={snapshot}
          chips={focusProjectChips(snapshot.attention, projectTargets)}
          filter={filter}
          onFilter={(next) => {
            setFilter(next);
            setTarget(next === null ? null : { kind: "project", ...next });
          }}
        />
      </View>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="never"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        className="flex-1"
        contentContainerStyle={{ paddingBottom: composerHeight + 16 }}
      >
        <View className="gap-2.5 pt-1">
          {groups.length >= 2 ? (
            <View className="mx-4">
              <Button
                tone="primary"
                fullWidth
                label={gt({
                  context: "button, approves every routine command below",
                })`Approve all ${{
                  count: allEntries.length,
                }}`}
                loading={busy.has("all")}
                disabled={allEntries.length === 0}
                onPress={() => void allow("all", allEntries, "accept")}
              />
            </View>
          ) : null}
          {decisions.map(renderDecision)}
        </View>
        <CompletedSection
          model={model}
          snapshot={snapshot}
          settleable={permissions.settleable}
          filter={filter}
          onOpen={(ref) => openThread(ref)}
        />
      </ScreenScrollView>
      <KeyboardStickyView
        pointerEvents="box-none"
        style={{ position: "absolute", left: 0, right: 0, bottom: 0 }}
        offset={{ closed: 0, opened: bottomGap - 8 }}
      >
        <View
          className="gap-1.5 bg-screen px-3 pt-2"
          style={{ paddingBottom: bottomGap }}
          onLayout={(event) => setComposerHeight(event.nativeEvent.layout.height)}
        >
          <UndoLine />
          {receipt !== null ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => openThread(receipt.ref)}
              className="flex-row items-center gap-1.5 px-2"
            >
              <SymbolView
                name="checkmark.circle"
                size={14}
                tintColorClassName="accent-icon-muted"
              />
              <Text className="min-w-0 shrink text-sm text-foreground-secondary" numberOfLines={1}>
                {gt`Sent to ${{ title: receipt.title }}`}
              </Text>
              <SymbolView name="chevron.right" size={11} tintColorClassName="accent-icon-muted" />
            </Pressable>
          ) : null}
          <FocusComposer
            model={model}
            target={target}
            targetLabel={targetLabel}
            resolution={resolution}
            newTask={newTask}
            projectTargets={projectTargets}
            tasks={snapshot.tasks}
            messageable={permissions.messageable}
            project={targetProject}
            onTarget={setTarget}
            onNewTask={() => setNewTask(true)}
            onSent={(next) => {
              setReceipt(next);
              if (newTask || resolution.kind === "newTask")
                setTarget({ kind: "task", ref: next.ref });
            }}
          />
        </View>
      </KeyboardStickyView>
    </View>
  );
}

function ProjectStrip(props: {
  readonly snapshot: FocusSnapshot;
  readonly chips: ReturnType<typeof focusProjectChips>;
  readonly filter: FocusProjectFilter | null;
  readonly onFilter: (filter: FocusProjectFilter | null) => void;
}) {
  const gt = useGT();
  const [runningOpen, setRunningOpen] = useState(false);
  const { running, offline } = props.snapshot;
  const runningCount = running.reduce((sum, project) => sum + project.count, 0);
  const selectedKey = props.filter === null ? null : focusProjectKey(props.filter);
  if (props.chips.length === 0 && runningCount === 0 && offline.length === 0) return null;
  return (
    <View className="gap-2 bg-screen py-2">
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerClassName="gap-2 px-4"
        keyboardShouldPersistTaps="handled"
      >
        {props.chips.map((chip) => (
          <Chip
            key={chip.key}
            size="small"
            selected={chip.key === selectedKey}
            label={
              chip.environmentName === null
                ? `${chip.title} ${chip.count}`
                : `${chip.title} · ${chip.environmentName} ${chip.count}`
            }
            onPress={() =>
              props.onFilter(
                chip.key === selectedKey
                  ? null
                  : { environmentId: chip.environmentId, projectId: chip.projectId },
              )
            }
          />
        ))}
        {runningCount > 0 ? (
          <Chip
            size="small"
            icon="play"
            selected={runningOpen}
            label={gt`${{ count: runningCount }} running`}
            onPress={() => setRunningOpen((value) => !value)}
          />
        ) : null}
        {offline.map((environment) => (
          <Chip
            key={environment.environmentId}
            size="small"
            icon="wifi.slash"
            label={environment.name}
            accessibilityLabel={gt`${{ name: environment.name }}, offline`}
          />
        ))}
      </ScrollView>
      {runningOpen ? (
        <View className="flex-row flex-wrap gap-x-4 gap-y-1 px-5">
          {running.map((project) => (
            <Text
              key={JSON.stringify([project.environmentId, project.projectId])}
              className="text-sm text-foreground-muted"
            >
              {project.projectTitle ?? project.projectId}{" "}
              <Text className="tabular-nums text-foreground-secondary">{project.count}</Text>
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function CompletedSection(props: {
  readonly model: FocusModel;
  readonly snapshot: FocusSnapshot;
  readonly settleable: FocusPermissions["settleable"];
  readonly filter: FocusProjectFilter | null;
  readonly onOpen: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState<FocusSettleFailure | null>(null);
  const settleTasks = useFocusSettle(props.model);
  const settle = async (refs: ReadonlyArray<ScopedThreadRef>) => {
    setFailure(null);
    setFailure(await settleTasks(refs));
  };
  const completed = props.snapshot.completed.filter(
    (item) =>
      props.filter === null ||
      focusProjectKey({
        environmentId: item.task.ref.environmentId,
        projectId: item.task.projectId,
      }) === focusProjectKey(props.filter),
  );
  if (completed.length === 0) return null;
  const settleRefs = completed.flatMap((item) =>
    props.settleable.has(item.task.key) ? [item.task.ref] : [],
  );
  const heading = gt({ context: "section heading, finished tasks and how many" })`Completed · ${{
    count: completed.length,
  }}`;
  return (
    <View className="pt-5">
      <View className="flex-row items-center px-4 pb-1">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={heading}
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen((value) => !value)}
          className="min-w-0 flex-1 flex-row items-center gap-1.5 py-1.5"
        >
          <Text className="font-t3-medium text-sm text-foreground-muted">{heading}</Text>
          <SymbolView
            name={open ? "chevron.up" : "chevron.down"}
            size={11}
            tintColorClassName="accent-icon-muted"
          />
        </Pressable>
        {open && settleRefs.length > 0 ? (
          <Pressable accessibilityRole="button" hitSlop={8} onPress={() => void settle(settleRefs)}>
            <Text className="font-t3-medium text-sm text-primary-text">
              {gt({ context: "button, settles every finished task listed" })`Settle all`}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {failure !== null ? (
        <Text accessibilityRole="alert" className="px-4 pb-1 text-sm text-danger-foreground">
          {failure.reason === null
            ? gt`${plural(
                { count: failure.count },
                {
                  one: "Could not settle 1 task.",
                  other: part`Could not settle ${{ count: failure.count }} tasks.`,
                },
              )}`
            : gt`${plural(
                { count: failure.count },
                {
                  one: part`Could not settle 1 task: ${{ reason: failure.reason }}`,
                  other: part`Could not settle ${{ count: failure.count }} tasks: ${{ reason: failure.reason }}`,
                },
              )}`}
        </Text>
      ) : null}
      {open
        ? completed.map((item) => {
            const summary = focusLastSentence(item.summary);
            return (
              <View key={item.task.key} className="flex-row items-center gap-3 px-4">
                <Pressable
                  accessibilityRole="button"
                  onPress={() => props.onOpen(item.task.ref)}
                  className="min-w-0 flex-1 gap-0.5 border-b border-border-subtle py-2.5"
                >
                  <Text className="font-t3-medium text-base text-foreground" numberOfLines={1}>
                    {item.task.title}
                  </Text>
                  {summary !== null ? (
                    <Text className="text-sm text-foreground-muted" numberOfLines={1}>
                      {summary}
                    </Text>
                  ) : null}
                </Pressable>
                {props.settleable.has(item.task.key) ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Settle ${{ title: item.task.title }}`}
                    hitSlop={10}
                    onPress={() => void settle([item.task.ref])}
                  >
                    <SymbolView
                      name="checkmark.circle"
                      size={20}
                      tintColorClassName="accent-icon-muted"
                    />
                  </Pressable>
                ) : null}
              </View>
            );
          })
        : null}
    </View>
  );
}

/** Settling from here offers the same undo as the thread list. */
function UndoLine() {
  const gt = useGT();
  const notice = useThreadUndoNotice();
  if (notice === null || notice.action !== "Settled") return null;
  const count = notice.count ?? 1;
  return (
    <View className="flex-row items-center gap-3 px-2">
      <Text className="min-w-0 flex-1 text-sm text-foreground-secondary" numberOfLines={1}>
        {gt`${plural(
          { count },
          { one: "Settled 1 task", other: part`Settled ${{ count }} tasks` },
        )}`}
      </Text>
      <Pressable accessibilityRole="button" hitSlop={10} onPress={() => void notice.undo()}>
        <Text className="font-t3-medium text-sm text-primary-text">{gt`Undo`}</Text>
      </Pressable>
    </View>
  );
}
