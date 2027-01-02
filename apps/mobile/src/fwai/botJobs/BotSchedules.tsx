// fwai: the scheduled tasks that speak in fwai Bot's window, over its jobs. Their settings page
// edits them; the rest is done here with the same commands it uses.
import { isExampleSchedule } from "@t3tools/client-runtime/fwai/bot-jobs/exampleJobs";
import {
  JOB_COPY,
  JOB_SCHEDULE_LABELS,
  jobText,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  scheduledTaskThreadMode,
  type EnvironmentId,
  type ScheduledTask,
  type ThreadId,
} from "@t3tools/contracts";
import { StackActions, useNavigation } from "@react-navigation/native";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { TreeRowBody } from "../../components/ui/TreeRow.shared";
import { startScheduledTaskEditor } from "../../features/settings/scheduled-task-editor-state";
import { editDraft } from "../../features/settings/scheduledTaskDraft";
import type { MessageResolver } from "../../i18n/messages";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useExampleJobs } from "./botJobsState";
import { JobDot, JobMeta, type JobDotTone } from "./JobRow";
import { useJobMoment, type JobMoment } from "./jobTime";

/** The schedules bound to the window; null until they are known. */
export function useBotSchedules(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ReadonlyArray<ScheduledTask> | null {
  const example = useExampleJobs(environmentId);
  const { data } = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  if (example !== null) return example.schedules;
  if (data === null) return null;
  // In the order they were made: one that is paused stays under the finger that paused it.
  return data.tasks
    .filter((task) => task.threadId === threadId && scheduledTaskThreadMode(task) !== "new_thread")
    .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
}

function scheduleWords(
  task: ScheduledTask,
  now: number,
  m: MessageResolver,
  moment: JobMoment,
): { readonly tone: JobDotTone; readonly status: string; readonly notes: ReadonlyArray<string> } {
  const last =
    task.lastRunAt === null
      ? []
      : [m(msg`Last: ${{ time: moment(Date.parse(task.lastRunAt), now) }}`)];
  if (task.blockedByPolicy !== undefined) {
    return { tone: "failed", status: m(msg("Blocked by policy")), notes: last };
  }
  if (!task.enabled) return { tone: "stopped", status: m(JOB_SCHEDULE_LABELS.paused), notes: last };
  const next =
    task.nextRunAt === null
      ? []
      : [m(msg`Next: ${{ time: moment(Date.parse(task.nextRunAt), now) }}`)];
  switch (task.lastRunStatus) {
    case "running":
      return { tone: "working", status: m(JOB_SCHEDULE_LABELS.running), notes: next };
    case "failed":
      return { tone: "failed", status: m(JOB_SCHEDULE_LABELS.failed), notes: next };
    case "succeeded":
      return { tone: "completed", status: m(JOB_SCHEDULE_LABELS.succeeded), notes: next };
    default:
      return { tone: "stopped", status: m(JOB_SCHEDULE_LABELS.never), notes: next };
  }
}

export function BotScheduleRow(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly task: ScheduledTask;
  readonly now: number;
  readonly online: boolean;
}) {
  const { environmentId, task, now, online } = props;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const options = { reportFailure: false };
  const setEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, options);
  const runNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, options);
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask, options);
  const [busy, setBusy] = useState(false);

  const act = async (
    title: string,
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    setBusy(true);
    const result = await command();
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(title, String(squashAtomCommandFailure(result)));
    }
  };
  const toggle = () =>
    void act(gt`Could not update task`, () =>
      setEnabled({ environmentId, input: { id: task.id, enabled: !task.enabled } }),
    );
  const run = {
    run: () =>
      void act(gt`Could not run task`, () => runNow({ environmentId, input: { id: task.id } })),
    edit: () => {
      startScheduledTaskEditor({
        environmentId,
        environmentLabel: props.environmentLabel,
        draft: editDraft(task),
      });
      navigation.dispatch(StackActions.replace("SettingsScheduledTaskEdit"));
    },
    toggle,
    delete: () =>
      void Dialog.confirm({
        title: m(jobText.scheduleDelete(task.title)),
        message: m(JOB_COPY.scheduleKept),
        confirmText: gt`Delete`,
        cancelText: gt`Cancel`,
        destructive: true,
        onConfirm: () =>
          void act(gt`Could not delete task`, () =>
            remove({ environmentId, input: { id: task.id } }),
          ),
      }),
  };
  const words = scheduleWords(task, now, m, useJobMoment());
  const disabled = !online || busy || isExampleSchedule(task.id);
  return (
    <View className="flex-row items-center pr-4">
      <View className="min-w-0 flex-1">
        <Menu
          title={task.title}
          actions={[
            ...(task.schedule.type === "webhook"
              ? []
              : [{ id: "run", title: gt`Run now`, attributes: { disabled } }]),
            { id: "edit", title: gt`Edit`, attributes: { disabled } },
            {
              id: "toggle",
              title: task.enabled ? gt`Pause` : gt`Resume`,
              attributes: { disabled },
            },
            { id: "delete", title: gt`Delete`, attributes: { destructive: true, disabled } },
          ]}
          onPressAction={({ nativeEvent }) => run[nativeEvent.event as keyof typeof run]?.()}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={[task.title, words.status, ...words.notes].join(", ")}
            accessibilityHint={gt`Shows actions`}
            className="active:opacity-70"
          >
            <TreeRowBody
              level={0}
              leading={<JobDot tone={words.tone} />}
              title={task.title}
              titleLines={1}
              meta={<JobMeta tone={words.tone} status={words.status} notes={words.notes} />}
              controls={null}
            />
          </Pressable>
        </Menu>
      </View>
      <ThemedSwitch
        value={task.enabled}
        disabled={disabled}
        accessibilityLabel={task.title}
        style={{ alignSelf: "center" }}
        onValueChange={toggle}
      />
    </View>
  );
}
