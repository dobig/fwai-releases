// fwai: the thread details card of fwai Bot's window: its schedules, today's jobs and what waits for
// the user. The frame, its place and its toggle are the ones every thread has.
import { jobText } from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import {
  type FwaiJobGroup,
  type FwaiJobRow,
  jobGroups,
  rowJobs,
  shortChain,
  startOfDay,
  urgentRowsFirst,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobList";
import type { FwaiJobSummary, ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, WifiOffIcon } from "lucide-react";
import { type ComponentProps, useState } from "react";

import { ThreadDetailsCard } from "../../components/chat/ThreadDetailsCard";
import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import type { ThreadDetailsPanel } from "../../components/chat/ThreadDetailsPanel";
import {
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "../../components/chat/threadDetailsPanelStyles";
import { ThreadDetailsSection } from "../../components/chat/ThreadDetailsSection";
import { Alert, AlertDescription } from "../../components/ui/alert";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { TooltipProvider } from "../../components/ui/tooltip";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { textDirection } from "../../textDirection";
import { BotSchedules } from "./BotSchedules";
import { type JobsAccess, useJobsAccess, useKnownJobs } from "./botJobsState";
import { BOT_JOBS_SURFACE } from "./botJobsSurface";
import { useJobsPanel } from "./botJobsView";
import { CardList, MoreButton } from "./CardList";
import { ExampleNote } from "./ExampleNote";
import { useJobTrigger } from "./jobActions";
import { JobDialog } from "./JobDialog";
import { HoverRow, JobHoverCard, JobIcon, JobTime, useJobStateText } from "./JobLook";
import { JobMenu } from "./JobMenu";
import { ROW_ACTIONS, ROW_TIME, ROW_TIME_HIDES, ROW_TITLE } from "./rowStyles";

/** Each group shows this many, so the card stays short however much there is. */
const SHOWN = 5;
/** Drawn at once of what "More" lists; scrolling to the end of them draws as many again. */
const DRAWN = 50;
const nextDrawn = (drawn: number, rows: number) => (drawn < rows ? drawn + DRAWN : drawn);

interface OpenChain {
  readonly key: string;
  /** Lists every job of the chain, not only those around the one it shows. */
  readonly whole: boolean;
}
const others = (row: FwaiJobRow) => rowJobs(row).filter((job) => job.id !== row.top.id);
const chainLines = (row: FwaiJobRow, whole: boolean) => {
  const { jobs, rest } = shortChain(row);
  return (whole ? others(row).length : jobs.length) + (rest > 0 ? 1 : 0);
};

interface RowContext {
  readonly windowRef: ScopedThreadRef;
  readonly access: JobsAccess;
}
interface RowProps extends RowContext {
  /** Waits for the user: a click shows the job in full, where they can deal with it. */
  readonly details: boolean;
}

export function OfflineNotice({ computer }: { readonly computer: string }) {
  const m = useMessages();
  return (
    <Alert variant="warning" size="compact">
      <WifiOffIcon />
      <AlertDescription>{m(jobText.offline(computer))}</AlertDescription>
    </Alert>
  );
}

export function BotJobsCard(props: ComponentProps<typeof ThreadDetailsPanel>) {
  const windowRef = { environmentId: props.environmentId, threadId: props.threadId };
  const access = useJobsAccess(props.environmentId);
  const m = useMessages();
  return (
    <>
      <ThreadDetailsCard
        threadRef={windowRef}
        anchor={props.anchor}
        handle={props.handle}
        contentKey="fwai-bot-jobs"
        label={m(BOT_JOBS_SURFACE)}
      >
        {() => (
          <div data-bot-jobs-card className="overflow-x-clip">
            <TooltipProvider>
              <ExampleNote environmentId={props.environmentId} />
              {access.offline ? (
                <div className="px-2 pt-2">
                  <OfflineNotice computer={access.computer} />
                </div>
              ) : null}
              <BotSchedules windowRef={windowRef} access={access} />
              <CardGroups windowRef={windowRef} access={access} />
            </TooltipProvider>
          </div>
        )}
      </ThreadDetailsCard>
      <JobDialog windowRef={windowRef} />
    </>
  );
}

function CardGroups(context: RowContext) {
  const gt = useGT();
  const now = Date.parse(`${useNowMinute()}:00.000Z`);
  const known = useKnownJobs({
    environmentId: context.windowRef.environmentId,
    state: null,
    since: startOfDay(now, 0),
    pages: 0,
  });
  if (known === null) return null;
  const groups = jobGroups(known.jobs.values(), now);
  const today = groups.find(({ key }) => key === "today");
  const waiting = groups.find(({ key }) => key === "waiting");
  return (
    <>
      {today === undefined ? (
        <ThreadDetailsSection
          headingId="bot-jobs-today"
          title={gt`Jobs · Today`}
          actions={<OpenPanel windowRef={context.windowRef} group="today" />}
        />
      ) : (
        <CardGroup
          {...context}
          title={gt`Jobs · Today · ${{ count: today.rows.length }}`}
          group={today}
          rows={urgentRowsFirst(today.rows)}
        />
      )}
      {waiting === undefined ? null : (
        <CardGroup
          {...context}
          title={gt`Waiting for you · ${{ count: waiting.rows.length }}`}
          group={waiting}
          rows={waiting.rows}
        />
      )}
    </>
  );
}

function CardGroup({
  title,
  group,
  rows,
  ...context
}: RowContext & {
  readonly title: string;
  readonly group: FwaiJobGroup;
  readonly rows: ReadonlyArray<FwaiJobRow>;
}) {
  const [all, setAll] = useState(false);
  const [drawn, setDrawn] = useState(DRAWN);
  const [open, setOpen] = useState<OpenChain | null>(null);
  const details = group.key === "waiting";
  const shown = rows.slice(0, all ? drawn : SHOWN);
  const chain = shown.find((row) => row.key === open?.key);
  const lines =
    (all ? rows.length : shown.length) +
    (chain === undefined ? 0 : chainLines(chain, open?.whole === true));
  return (
    <ThreadDetailsSection
      headingId={`bot-jobs-${group.key}`}
      data-bot-jobs-group={group.key}
      title={title}
      actions={<OpenPanel windowRef={context.windowRef} group={group.key} />}
    >
      <div>
        <CardList rows={lines} onNearEnd={() => setDrawn((was) => nextDrawn(was, rows.length))}>
          {shown.map((row) =>
            row.chain === null ? (
              <JobRow key={row.key} job={row.top} details={details} {...context} />
            ) : (
              <ChainRow
                key={row.key}
                row={row}
                open={open?.key === row.key ? open : null}
                onOpen={setOpen}
                details={details}
                {...context}
              />
            ),
          )}
        </CardList>
        {rows.length > SHOWN ? (
          <MoreButton
            expanded={all}
            remaining={rows.length - SHOWN}
            onToggle={() => {
              setAll(!all);
              setDrawn(DRAWN);
            }}
          />
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

function OpenPanel({
  windowRef,
  group,
}: {
  readonly windowRef: ScopedThreadRef;
  readonly group: FwaiJobGroup["key"];
}) {
  const gt = useGT();
  const { open, toggle } = useJobsPanel(windowRef, group);
  const label = open
    ? gt`Close workbench`
    : group === "waiting"
      ? gt`Show all waiting jobs`
      : gt`Show all jobs`;
  return (
    <SharedTooltipTrigger
      render={
        <ThreadDetailsControl
          size="icon-xs"
          variant="ghost"
          part="icon"
          data-bot-jobs-open={group}
          aria-label={label}
          aria-expanded={open}
          onClick={toggle}
        />
      }
      label={label}
      side="left"
    >
      <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground" />
    </SharedTooltipTrigger>
  );
}

function RowFace({
  job,
  windowRef,
  access,
  chain = false,
}: RowContext & { readonly job: FwaiJobSummary; readonly chain?: boolean }) {
  const stateText = useJobStateText();
  return (
    <>
      <JobIcon
        environmentId={windowRef.environmentId}
        job={job}
        offline={access.offline}
        chain={chain}
      />
      <span className="min-w-0 flex-1">
        <span className={ROW_TITLE} dir={textDirection(job.name)}>
          {job.name}
        </span>
      </span>
      <span className="sr-only">{stateText(job, access.offline)}</span>
      <span className={cn(ROW_TIME, ROW_TIME_HIDES)}>
        <JobTime job={job} brief />
      </span>
    </>
  );
}

function JobRow({ job, details, ...context }: RowProps & { readonly job: FwaiJobSummary }) {
  const { windowRef, access } = context;
  const trigger = useJobTrigger(windowRef, access.canChange, details);
  return (
    <li className="group relative flex h-8 items-center rounded-lg">
      <HoverRow {...trigger(job)} card={<JobHoverCard job={job} offline={access.offline} />}>
        <RowFace job={job} {...context} />
      </HoverRow>
      <div className={ROW_ACTIONS}>
        <JobMenu windowRef={windowRef} job={job} canChange={access.canChange} />
      </div>
    </li>
  );
}

/** One line for the chain; its title opens the job it stands for, the arrow shows a few more. */
function ChainRow({
  row,
  open,
  onOpen,
  details,
  ...context
}: RowProps & {
  readonly row: FwaiJobRow;
  readonly open: OpenChain | null;
  readonly onOpen: (chain: OpenChain | null) => void;
}) {
  const gt = useGT();
  const { windowRef, access } = context;
  const { top } = row;
  const trigger = useJobTrigger(windowRef, access.canChange, details);
  const { jobs, rest } = shortChain(row);
  return (
    <li>
      <div className={cn("group relative", THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS)}>
        <HoverRow
          part="primary"
          {...trigger(top)}
          card={<JobHoverCard job={top} offline={access.offline} chain={rowJobs(row).length} />}
        >
          <RowFace job={top} chain {...context} />
        </HoverRow>
        <div className={cn(ROW_ACTIONS, "right-9")}>
          <JobMenu windowRef={windowRef} job={top} canChange={access.canChange} />
        </div>
        <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
        <ThreadDetailsControl
          size="sm"
          variant="ghost"
          part="secondary"
          aria-expanded={open !== null}
          aria-label={gt`Other jobs in the chain of “${{ name: top.name }}”`}
          onClick={() => onOpen(open === null ? { key: row.key, whole: false } : null)}
        >
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3.5 text-muted-foreground transition-transform",
              open !== null && "rotate-180",
            )}
          />
        </ThreadDetailsControl>
      </div>
      {open !== null ? (
        <ul className="m-0 list-none p-0 ps-6.5">
          {(open.whole ? others(row) : jobs).map((job) => (
            <JobRow key={job.id} job={job} details={details} {...context} />
          ))}
          {rest > 0 ? (
            <li>
              <MoreButton
                expanded={open.whole}
                remaining={rest}
                onToggle={() => onOpen({ key: row.key, whole: !open.whole })}
              />
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}
