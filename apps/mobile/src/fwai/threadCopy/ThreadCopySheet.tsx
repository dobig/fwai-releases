import { useWithoutAgentProjects } from "../personalAgent/agentProjects"; // fwai:
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  threadCopyFailureMessage,
  toThreadCopyFailure,
  type ThreadCopyFailure,
} from "@t3tools/client-runtime/state/fwai-thread-copy";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  type ProjectId,
  ThreadId,
  threadCopyCanRetryWithoutCode,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useAdaptiveWorkspaceLayout } from "../../features/layout/AdaptiveWorkspaceLayout";
import { useSelectWorkspaceDetail } from "../../features/layout/workspace/useSelectWorkspaceDetail";
import { uuidv4 } from "../../lib/uuid";
import { useProjects, useThreadShell } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadCopy, type ThreadCopyParams, threadCopyTargetsAtom } from "./threadCopyState";

/** "Copy to another environment…": the thread's conversation, and optionally its code. */
export function ThreadCopySheet({ route }: StaticScreenProps<ThreadCopyParams>) {
  const threadRef = {
    environmentId: EnvironmentId.make(route.params.environmentId),
    threadId: ThreadId.make(route.params.threadId),
  };
  const gt = useGT();
  const navigation = useNavigation();
  const resolve = useMessages();
  const selectDetail = useSelectWorkspaceDetail();
  const insets = useSafeAreaInsets();
  const { layout } = useAdaptiveWorkspaceLayout();
  const thread = useThreadShell(threadRef);
  const projects = useProjects();
  const { environments } = useEnvironments();
  const targets = useAtomValue(threadCopyTargetsAtom(threadRef.environmentId));
  const copy = useAtomCommand(threadCopy.copy, { reportFailure: false });

  const [pickedEnvironment, setPickedEnvironment] = useState<EnvironmentId | null>(null);
  const [pickedProject, setPickedProject] = useState<ProjectId | null>(null);
  const [withCode, setWithCode] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ThreadCopyFailure | null>(null);
  // One id per copy asked for: retrying after a lost answer lands on the same thread.
  const [copyId] = useState(() => uuidv4().replaceAll("-", ""));

  const labelOf = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label ??
    environmentId;
  const environmentId =
    pickedEnvironment !== null && targets.includes(pickedEnvironment)
      ? pickedEnvironment
      : (targets[0] ?? null);
  const sourceKey =
    projects.find(
      (project) =>
        project.environmentId === threadRef.environmentId && project.id === thread?.projectId,
    )?.repositoryIdentity?.canonicalKey ?? null;
  const targetProjects = useWithoutAgentProjects(projects).filter(
    (project) =>
      project.environmentId === environmentId &&
      project.isScratch !== true &&
      project.archivedAt == null,
  );
  const project =
    targetProjects.find((candidate) => candidate.id === pickedProject) ??
    targetProjects.find(
      (candidate) => sourceKey !== null && candidate.repositoryIdentity?.canonicalKey === sourceKey,
    ) ??
    targetProjects[0] ??
    null;
  const sameRepository =
    sourceKey !== null && project?.repositoryIdentity?.canonicalKey === sourceKey;
  const codeAllowed = useAtomValue(
    threadCopy.canCopyCodeAtom(threadRef.environmentId)(environmentId),
  );
  const includeCode = withCode && sameRepository && codeAllowed;

  const run = async (code: boolean) => {
    if (environmentId === null || project === null) return;
    setBusy(true);
    setError(null);
    const result = await copy({
      source: threadRef,
      targetEnvironmentId: environmentId,
      projectId: project.id,
      withCode: code,
      copyId,
    });
    setBusy(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      setError(toThreadCopyFailure(squashAtomCommandFailure(result)));
      return;
    }
    // An independent thread: Select it, which also dismisses this overlay sheet.
    const select = () =>
      selectDetail({
        name: "Thread",
        params: { environmentId, threadId: result.value.threadId },
      });
    if (!result.value.codeSkipped) {
      select();
      return;
    }
    // Raised while the sheet is still up, and selecting on OK: an alert raised during the
    // sheet's dismissal can be dropped on iOS.
    Dialog.alert(
      gt`Copied to ${{ environment: labelOf(environmentId) }}`,
      gt`Only the conversation was copied: the thread is not in a git repository.`,
      [{ text: gt`OK`, onPress: select }],
    );
  };

  const canRetryWithoutCode =
    error !== null &&
    includeCode &&
    error.reason !== "unavailable" &&
    threadCopyCanRetryWithoutCode(error.reason);

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={gt`Copy to another environment`}
        onCancel={() => navigation.goBack()}
        dismissDisabled={busy}
        confirm={{
          label: gt({ context: "button, copy a thread" })`Copy`,
          onPress: () => void run(includeCode),
          disabled: environmentId === null || project === null,
          loading: busy,
        }}
      />
      <ScreenContent insetHorizontal={layout.usesSplitView}>
        <ScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
          contentContainerClassName="gap-5 px-4 pt-3"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 16 }}
        >
          {environmentId === null ? (
            <Text className="px-2 text-sm text-foreground-muted">
              {gt`No other environment of yours is connected.`}
            </Text>
          ) : (
            <>
              <ListSection title={gt`Environment`}>
                {targets.map((target, index) => (
                  <ListChoiceRow
                    key={target}
                    label={labelOf(target)}
                    selected={target === environmentId}
                    separated={index > 0}
                    disabled={busy}
                    onPress={() => {
                      setPickedEnvironment(target);
                      setPickedProject(null);
                      setError(null);
                    }}
                  />
                ))}
              </ListSection>
              <ListSection title={gt`Project`}>
                {targetProjects.length === 0 ? (
                  <Text className="px-4 py-3 text-sm text-foreground-muted">
                    {gt`That environment has no projects.`}
                  </Text>
                ) : (
                  targetProjects.map((candidate, index) => (
                    <ListChoiceRow
                      key={candidate.id}
                      label={candidate.title}
                      selected={candidate.id === project?.id}
                      separated={index > 0}
                      disabled={busy}
                      onPress={() => {
                        setPickedProject(candidate.id);
                        setError(null);
                      }}
                    />
                  ))
                )}
              </ListSection>
              <ListSection
                {...(project !== null && !sameRepository
                  ? { footer: gt`This project is not the same repository.` }
                  : !codeAllowed
                    ? { footer: gt`This connection can't copy code changes.` }
                    : {})}
              >
                <ListToggleRow
                  label={gt`Include code changes`}
                  value={includeCode}
                  disabled={busy || !sameRepository || !codeAllowed}
                  onValueChange={setWithCode}
                />
              </ListSection>
            </>
          )}
          {error === null ? null : (
            <View className="gap-3 px-2">
              <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
                {threadCopyFailureMessage(error, resolve)}
              </Text>
              {canRetryWithoutCode ? (
                <Button
                  label={gt`Copy conversation only`}
                  tone="secondary"
                  disabled={busy}
                  onPress={() => void run(false)}
                />
              ) : null}
            </View>
          )}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
