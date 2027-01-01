// fwai: fwai Bot's own schedules, those that speak in its window, in its thread details card.
import { isExampleSchedule } from "@t3tools/client-runtime/fwai/bot-jobs/exampleJobs";
import { useAtomValue } from "@effect/atom-react";
import {
  JOB_COPY,
  JOB_SCHEDULE_LABELS,
  jobText,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  reportedScheduledRunStatus,
  type ScheduledTask,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  CalendarClockIcon,
  CirclePauseIcon,
  PencilIcon,
  PlayIcon,
  RepeatIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { ThreadDetailsSection } from "../../components/chat/ThreadDetailsSection";
import { ThreadRelationshipIcon } from "../../components/chat/ThreadRelationshipIcon";
import { scheduleLabel } from "../../components/settings/scheduledTasksSettings.logic";
import { ThreadHoverCard } from "../../components/ThreadHoverCard";
import { MenuItem, MenuSeparator } from "../../components/ui/menu";
import { Switch } from "../../components/ui/switch";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { requestConfirmDialog } from "../../confirmDialog";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import type { JobsAccess } from "./botJobsState";
import { CardLine, HoverRow, JOB_DOT, JobStatus, useJobTime } from "./JobLook";
import { CardList, MoreButton } from "./CardList";
import { useExample } from "./exampleJobs";
import { MoreMenu } from "./JobMenu";
import { ROW_ACTIONS, ROW_TIME, ROW_TITLE, SECTION_NOTE } from "./rowStyles";

const SHOWN = 3;

/** The next to run first, the paused ones last. */
const byNextRun = (left: ScheduledTask, right: ScheduledTask) =>
  Number(right.enabled) - Number(left.enabled) ||
  (left.nextRunAt ?? "9").localeCompare(right.nextRunAt ?? "9") ||
  left.title.localeCompare(right.title);

export function BotSchedules({
  windowRef,
  access,
}: {
  readonly windowRef: ScopedThreadRef;
  readonly access: JobsAccess;
}) {
  const m = useMessages();
  const [all, setAll] = useState(false);
  const { data, error } = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: windowRef.environmentId, input: {} }),
    m,
  );
  const example = useExample(windowRef.environmentId);
  const tasks = (example?.schedules ?? data?.tasks ?? [])
    .filter(({ threadId }) => threadId === windowRef.threadId)
    .toSorted(byNextRun);
  const rest = tasks.length - SHOWN;
  return (
    <ThreadDetailsSection
      headingId="bot-schedules"
      data-bot-jobs-group="schedules"
      title={m(JOB_COPY.schedules)}
    >
      {tasks.length === 0 && error === null ? null : (
        <div>
          {tasks.length > 0 ? (
            <CardList rows={all ? tasks.length : Math.min(tasks.length, SHOWN)}>
              {(all ? tasks : tasks.slice(0, SHOWN)).map((task) => (
                <ScheduleRow
                  key={task.id}
                  task={task}
                  timeZone={example === null ? data?.timeZone : undefined}
                  environmentId={windowRef.environmentId}
                  offline={access.offline}
                />
              ))}
            </CardList>
          ) : error === null ? null : (
            <p className={cn(SECTION_NOTE, "text-destructive")}>{error}</p>
          )}
          {rest > 0 ? (
            <MoreButton
              expanded={all}
              remaining={rest}
              onToggle={() => setAll((shown) => !shown)}
            />
          ) : null}
        </div>
      )}
    </ThreadDetailsSection>
  );
}

function ScheduleRow({
  task,
  timeZone,
  environmentId,
  offline,
}: {
  readonly task: ScheduledTask;
  readonly timeZone: string | undefined;
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly offline: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const now = Date.parse(`${useNowMinute()}:00.000Z`);
  const format = useClientSettings((settings) => settings.timestampFormat);
  const time = useJobTime();
  const permitted = useAtomValue(
    serverEnvironment.runScheduledTaskNow.permissionAtom(environmentId),
  );
  const setEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    reportFailure: false,
  });
  const run = useAtomCommand(serverEnvironment.runScheduledTaskNow, { reportFailure: false });
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const example = isExampleSchedule(task.id);
  const locked = offline || !permitted || busy || example;
  const name = task.title;
  const status = reportedScheduledRunStatus(task);
  const paused = !task.enabled || task.blockedByPolicy !== undefined;
  const tone = paused
    ? "parked"
    : status === "failed"
      ? "error"
      : status === "running" || status === "queued"
        ? "running"
        : status === "succeeded"
          ? "done"
          : "parked";
  const next =
    task.nextRunAt === null
      ? null
      : formatUpcomingTimestamp(task.nextRunAt, format, now, undefined, m);
  const lastAt = task.lastRunAt == null ? null : time.at(Date.parse(task.lastRunAt));
  const last = m(JOB_SCHEDULE_LABELS[status ?? "never"]);
  const pausedText = task.blockedByPolicy ?? m(JOB_SCHEDULE_LABELS.paused);

  const change = async (act: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    setBusy(true);
    const result = await act();
    setBusy(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Couldn't update the scheduled task`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
      }),
    );
  };
  const toggle = () =>
    void change(() =>
      setEnabled({ environmentId, input: { id: task.id, enabled: !task.enabled } }),
    );
  const edit = () => {
    if (example) return;
    void navigate({
      to: "/settings/scheduled-tasks",
      search: { environmentId, taskId: task.id },
    });
  };
  const confirmRemove = async () => {
    const message = `${m(jobText.scheduleDelete(name))}\n${m(JOB_COPY.scheduleKept)}`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (confirmed) void change(() => remove({ environmentId, input: { id: task.id } }));
  };

  return (
    <li className="group relative flex h-8 items-center rounded-lg">
      <HoverRow
        onClick={edit}
        card={
          <ThreadHoverCard title={name} wrapTitle>
            <div className="flex min-w-0 items-center justify-between gap-4">
              <JobStatus tone={tone}>{paused ? pausedText : last}</JobStatus>
              <span className="tabular-nums">{lastAt}</span>
            </div>
            <CardLine icon={RepeatIcon}>
              {scheduleLabel(task.schedule, format, timeZone, task.nextRunAt, m)}
            </CardLine>
            {paused || next === null ? null : (
              <CardLine icon={CalendarClockIcon}>
                <T>
                  Next: <Var>{next}</Var>
                </T>
              </CardLine>
            )}
          </ThreadHoverCard>
        }
      >
        <ThreadRelationshipIcon
          status={null}
          fallbackIcon={CalendarClockIcon}
          dotClassName={JOB_DOT[tone]}
        />
        <span className="min-w-0 flex-1">
          <span className={ROW_TITLE} dir={textDirection(name)}>
            {name}
          </span>
        </span>
        {paused ? null : <span className="sr-only">{last}</span>}
        <span className={cn(ROW_TIME, "group-focus-within:hidden group-hover:hidden")}>
          {paused ? pausedText : next}
        </span>
        {/* Room for the buttons that take its place. */}
        <span className="hidden w-12 shrink-0 group-focus-within:block group-hover:block" />
      </HoverRow>
      <div className={cn(ROW_ACTIONS, "right-2.5")}>
        <MoreMenu name={name}>
          {/* A webhook's runs need a request to its address. */}
          {task.schedule.type === "webhook" ? null : (
            <MenuItem
              disabled={locked || status === "running"}
              onClick={() => void change(() => run({ environmentId, input: { id: task.id } }))}
            >
              <PlayIcon /> <T context="verb, a schedule">Run now</T>
            </MenuItem>
          )}
          <MenuItem onClick={edit}>
            <PencilIcon /> <T context="verb, change the schedule">Edit</T>
          </MenuItem>
          <MenuItem disabled={locked} onClick={toggle}>
            {task.enabled ? <CirclePauseIcon /> : <PlayIcon />}
            {task.enabled
              ? gt({ context: "verb, a schedule" })`Pause`
              : gt({ context: "verb, a schedule" })`Resume`}
          </MenuItem>
          <MenuSeparator />
          <MenuItem disabled={locked} variant="destructive" onClick={() => void confirmRemove()}>
            <Trash2Icon /> <T context="verb, delete the scheduled task">Delete</T>
          </MenuItem>
        </MoreMenu>
        <Switch
          checked={task.enabled}
          disabled={locked}
          aria-label={task.enabled ? gt`Pause ${{ title: name }}` : gt`Resume ${{ title: name }}`}
          onCheckedChange={toggle}
        />
      </div>
    </li>
  );
}
