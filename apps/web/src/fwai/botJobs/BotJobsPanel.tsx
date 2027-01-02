// fwai: every job of fwai Bot's, in the right panel of its window. Rows, connectors and the line at
// the bottom are the subagents panel's.
import {
  JOB_COPY,
  JOB_GROUP_LABELS,
  jobCountText,
  jobFilterLabel,
  jobText,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import {
  ENDED_JOB_FILTERS,
  filterCount,
  type FwaiJobFilter,
  type FwaiJobGroup,
  type FwaiJobRow,
  type FwaiJobTone,
  jobPagesFor,
  jobGroups,
  jobWeekStart,
  type KnownJobs,
  OPEN_JOB_FILTERS,
  rowJobs,
  shortChain,
  urgentRowsFirst,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobList";
import { type FwaiJobSummary, ProviderInstanceId, type ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  FolderIcon,
  GitForkIcon,
  ListFilterIcon,
  ListIcon,
  XIcon,
} from "lucide-react";
import { memo, type ReactNode, useEffect, useRef, useState } from "react";

import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import {
  SubagentRowLayout,
  ThreadSubagentsPanel,
} from "../../components/chat/ThreadSubagentsPanel";
import { EnvironmentSubagentAvatar } from "../../components/chat/V2LifecycleRow";
import { ThreadHoverCardPopup } from "../../components/ThreadHoverCard";
import { Button } from "../../components/ui/button";
import { CollapsibleSectionHeader } from "../../components/ui/collapsible-section-header";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
} from "../../components/ui/menu";
import { ScrollArea } from "../../components/ui/scroll-area";
import { Spinner } from "../../components/ui/spinner";
import { TooltipProvider } from "../../components/ui/tooltip";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { OfflineNotice } from "./BotJobsCard";
import {
  botJobs,
  type JobsAccess,
  useIsBotJobsWindow,
  useJobsAccess,
  useKnownJobs,
} from "./botJobsState";
import { filterJobs, useBotJobsView } from "./botJobsView";
import { MoreButton } from "./CardList";
import { ExampleNote } from "./ExampleNote";
import { useJobTrigger } from "./jobActions";
import {
  Dot,
  JOB_DOT,
  JOB_TEXT,
  JobHoverCard,
  JobTime,
  shownTone,
  useJobLine,
  useJobStateText,
} from "./JobLook";
import { JobMenu } from "./JobMenu";
import { useKeptScroll } from "./keepScroll";

/** Shown of a group by date at first, so that what waits for the user is not far down. */
const SHOWN = 10;

/** What the panel's subagents tab holds: in the Bot's window, its jobs. */
export function SubagentsOrJobs({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  return useIsBotJobsWindow(threadRef) ? (
    <BotJobsPanel windowRef={threadRef} />
  ) : (
    <ThreadSubagentsPanel threadRef={threadRef} />
  );
}

function BotJobsPanel({ windowRef }: { readonly windowRef: ScopedThreadRef }) {
  const { environmentId } = windowRef;
  const access = useJobsAccess(environmentId);
  const filter = useBotJobsView((state) => state.filter);
  const [older, setOlder] = useState({ filter, pages: 0 });
  const now = Date.parse(`${useNowMinute()}:00.000Z`);
  // Each filter pages through its own history. Every job that has not ended is in the list already.
  const { state, paged, pages } = jobPagesFor(filter, older.filter === filter ? older.pages : 0);
  const known = useKnownJobs({
    environmentId,
    state,
    since: paged ? jobWeekStart(now) : null,
    pages,
  });
  if (known === null) {
    return access.offline ? (
      <div className="p-2">
        <OfflineNotice computer={access.computer} />
      </div>
    ) : (
      <div className="flex justify-center p-4">
        <Spinner size="sm" />
      </div>
    );
  }
  return (
    <TooltipProvider>
      <div data-bot-jobs-panel className="flex h-full min-h-0 flex-col">
        <ExampleNote environmentId={environmentId} />
        <FilterBar filter={filter} known={known} />
        {access.offline ? (
          <div className="px-2 pt-1 pb-2">
            <OfflineNotice computer={access.computer} />
          </div>
        ) : null}
        <Groups
          key={filter ?? "all"}
          windowRef={windowRef}
          access={access}
          known={known}
          more={paged && known.older !== null}
          groups={jobGroups(known.jobs.values(), now, filter)}
          filtered={filter !== null}
          onOlder={() => setOlder({ filter, pages: pages + 1 })}
          onRetry={() =>
            known.failed && botJobs.retryOlder(appAtomRegistry, environmentId, known.failed, state)
          }
        />
        <Totals known={known} />
      </div>
    </TooltipProvider>
  );
}

function FilterBar({
  filter,
  known,
}: {
  readonly filter: FwaiJobFilter | null;
  readonly known: KnownJobs;
}) {
  const m = useMessages();
  const picked = filter === null ? null : m(jobFilterLabel(filter));
  const item = (key: FwaiJobFilter) => (
    <MenuItem key={key} onClick={() => filterJobs(key)}>
      <Dot tone={key === "unread" ? "done" : key} /> {m(jobFilterLabel(key))}
      <MenuShortcut>
        {filter === key ? <CheckIcon className="size-3.5" /> : filterCount(known, key)}
      </MenuShortcut>
    </MenuItem>
  );
  return (
    <div className="flex h-8 shrink-0 items-center justify-end gap-0.5 px-2 pt-1 text-2xs text-muted-foreground">
      {filter === null ? null : (
        <>
          <span className="min-w-0 flex-1 truncate ps-1">
            {m(jobText.filtered(m(jobFilterLabel(filter)), filterCount(known, filter)))}
          </span>
          <ThreadDetailsControl
            part="icon"
            size="icon-xs"
            variant="ghost"
            aria-label={m(JOB_COPY.filterClear)}
            onClick={() => filterJobs(null)}
          >
            <XIcon className="size-3.5" />
          </ThreadDetailsControl>
        </>
      )}
      <Menu>
        <MenuTrigger
          render={
            <ThreadDetailsControl
              part="icon"
              size="icon-xs"
              variant="ghost"
              tone={filter === null ? "default" : "primary"}
              aria-label={picked === null ? m(JOB_COPY.filter) : m(jobText.filterBy(picked))}
            />
          }
        >
          <ListFilterIcon className="size-3.5" />
        </MenuTrigger>
        <MenuPopup align="end" className="min-w-48">
          <MenuItem onClick={() => filterJobs(null)}>
            <ListIcon /> {m(JOB_COPY.filterAll)}
            <MenuShortcut>
              {filter === null ? <CheckIcon className="size-3.5" /> : known.counts.total}
            </MenuShortcut>
          </MenuItem>
          <MenuSeparator />
          {OPEN_JOB_FILTERS.map(item)}
          <MenuSeparator />
          {ENDED_JOB_FILTERS.map(item)}
        </MenuPopup>
      </Menu>
    </div>
  );
}

function Totals({ known }: { readonly known: KnownJobs }) {
  const m = useMessages();
  const order: ReadonlyArray<FwaiJobTone> = [
    "running",
    "stuck",
    "waiting_for_user",
    "error",
    "external",
    "done",
    "parked",
    "dropped",
  ];
  const parts = order.flatMap((tone) => {
    const count = filterCount(known, tone);
    return count > 0 ? [jobCountText(tone, count, m)] : [];
  });
  return (
    <footer className="flex items-center justify-between border-t border-border/60 px-2.5 py-1.5 text-2xs text-muted-foreground">
      <span className="min-w-0 truncate tabular-nums">
        {[m(jobText.total(known.counts.total)), ...parts].join(" · ")}
      </span>
    </footer>
  );
}

interface RowContext {
  readonly windowRef: ScopedThreadRef;
  readonly offline: boolean;
  readonly canChange: boolean;
}
interface RowProps extends RowContext {
  /** Waits for the user: a click shows the job in full, where they can deal with it. */
  readonly details?: boolean;
}

function Groups({
  windowRef,
  access,
  known,
  more,
  groups,
  filtered,
  onOlder,
  onRetry,
}: {
  readonly windowRef: ScopedThreadRef;
  readonly access: JobsAccess;
  readonly known: KnownJobs;
  /** There are more ended jobs than these. */
  readonly more: boolean;
  readonly groups: ReadonlyArray<FwaiJobGroup>;
  readonly filtered: boolean;
  readonly onOlder: () => void;
  readonly onRetry: () => void;
}) {
  const m = useMessages();
  const stop = useBotJobsView((state) => state.stop);
  const kept = useKeptScroll(known.jobs);
  const context = { windowRef, offline: access.offline, canChange: access.canChange };
  const olderRows = groups.find(({ key }) => key === "older")?.rows ?? [];
  const next = (
    <OlderButton known={known} disabled={access.offline} onOlder={onOlder} onRetry={onRetry} />
  );
  return (
    <ScrollArea scrollFade className="min-h-0 flex-1">
      <div ref={kept} className="flex flex-col px-1.5 pb-1.5 [overflow-anchor:none]">
        {groups.map(({ key, rows }) =>
          key === "older" ? null : (
            <Group
              // Opened again for the same group, it lists everything and is scrolled to once more.
              key={stop?.group === key ? `${key}:${stop.visit}` : key}
              label={m(JOB_GROUP_LABELS[key])}
              rows={key === "today" ? urgentRowsFirst(rows) : rows}
              whole={key === "waiting" || filtered || stop?.group === key}
              here={stop?.group === key}
              foldable={key !== "waiting" && !filtered}
              details={key === "waiting"}
              {...context}
            />
          ),
        )}
        {olderRows.length > 0 || more ? (
          <Group
            key={filtered ? "older:filtered" : "older"}
            label={m(JOB_GROUP_LABELS.older)}
            rows={olderRows}
            whole
            foldable={false}
            startsFolded={!filtered}
            more={more}
            onFirstOpen={olderRows.length === 0 ? onOlder : undefined}
            after={more ? next : null}
            {...context}
          />
        ) : null}
      </div>
    </ScrollArea>
  );
}

function OlderButton({
  known,
  disabled,
  onOlder,
  onRetry,
}: {
  readonly known: KnownJobs;
  readonly disabled: boolean;
  readonly onOlder: () => void;
  readonly onRetry: () => void;
}) {
  const m = useMessages();
  if (known.loading)
    return (
      <div className="flex h-8 items-center px-2">
        <Spinner size="xs" />
      </div>
    );
  return (
    <ThreadDetailsControl
      variant="ghost"
      size="sm"
      tone="muted"
      disabled={disabled}
      onClick={known.failed === null ? onOlder : onRetry}
    >
      {m(known.failed === null ? JOB_COPY.loadMore : JOB_COPY.loadFailed)}
    </ThreadDetailsControl>
  );
}

function Group({
  label,
  rows,
  whole,
  foldable,
  here = false,
  startsFolded = false,
  more = false,
  onFirstOpen,
  after = null,
  ...context
}: RowProps & {
  readonly label: string;
  readonly rows: ReadonlyArray<FwaiJobRow>;
  /** Starts with every row listed. */
  readonly whole: boolean;
  /** Offers to go back to the first few. */
  readonly foldable: boolean;
  /** The panel was opened for this group. */
  readonly here?: boolean;
  readonly startsFolded?: boolean;
  /** There are more rows than are known. */
  readonly more?: boolean;
  readonly onFirstOpen?: (() => void) | undefined;
  readonly after?: ReactNode;
}) {
  const top = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(!startsFolded);
  const [all, setAll] = useState(whole);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls to the group the panel was opened for, once it is on screen
  useEffect(() => {
    if (here) top.current?.scrollIntoView({ block: "start" });
  }, [here]);
  const shown = all || !foldable ? rows : rows.slice(0, SHOWN);
  return (
    <section ref={top}>
      <CollapsibleSectionHeader
        variant="panel"
        expanded={open}
        onClick={() => {
          if (!open) onFirstOpen?.();
          setOpen(!open);
        }}
        accessory={
          <span className="shrink-0 text-2xs font-normal tabular-nums">
            {more ? (rows.length > 0 ? `${rows.length}+` : null) : rows.length}
          </span>
        }
      >
        {label}
      </CollapsibleSectionHeader>
      {open ? (
        <>
          <ul className="m-0 flex list-none flex-col p-0">
            {shown.map((row) =>
              row.chain === null ? (
                <PanelRow key={row.key} job={row.top} depth={0} {...context} />
              ) : (
                <ChainRows key={row.key} row={row} {...context} />
              ),
            )}
          </ul>
          {foldable && rows.length > SHOWN ? (
            <MoreButton
              expanded={all}
              remaining={rows.length - SHOWN}
              onToggle={() => setAll(!all)}
            />
          ) : null}
          {after}
        </>
      ) : null}
    </section>
  );
}

/** The job that matters most stands for its chain; the arrow hangs the others under it. */
function ChainRows({ row, ...context }: RowProps & { readonly row: FwaiJobRow }) {
  const [open, setOpen] = useState(false);
  const [whole, setWhole] = useState(false);
  const { jobs, rest } = shortChain(row);
  const others = rowJobs(row).filter((job) => job.id !== row.top.id);
  return (
    <>
      <PanelRow
        job={row.top}
        depth={0}
        others={others.length}
        open={open}
        onToggle={() => setOpen(!open)}
        {...context}
      />
      {open
        ? (whole ? others : jobs).map((job) => (
            <PanelRow key={job.id} job={job} depth={1} {...context} />
          ))
        : null}
      {open && rest > 0 ? (
        <li className="list-none ps-7">
          <MoreButton expanded={whole} remaining={rest} onToggle={() => setWhole(!whole)} />
        </li>
      ) : null}
    </>
  );
}

const NO_PROVIDER = ProviderInstanceId.make("none");

/** Drawn again only when its job changes: a list of hundreds hears of every change to any. */
const PanelRow = memo(function PanelRow({
  windowRef,
  offline,
  canChange,
  job,
  depth,
  others = 0,
  open = false,
  onToggle,
  details = false,
}: RowProps & {
  readonly job: FwaiJobSummary;
  readonly depth: number;
  /** The jobs on its chain besides it, when it stands for the chain. */
  readonly others?: number;
  readonly open?: boolean;
  readonly onToggle?: () => void;
}) {
  const gt = useGT();
  const trigger = useJobTrigger(windowRef, canChange, details);
  const stateText = useJobStateText();
  const line = useJobLine()(job);
  const tone = shownTone(job, offline);
  return (
    <li className="list-none" data-job-row={job.id}>
      <SubagentRowLayout
        rowId={job.id}
        depth={depth}
        avatar={
          <EnvironmentSubagentAvatar
            environmentId={windowRef.environmentId}
            providerInstanceId={job.owner?.providerInstanceId ?? NO_PROVIDER}
            status="completed"
            dotClassName={JOB_DOT[tone]}
          />
        }
        title={job.name}
        titleBadge={
          others > 0 ? (
            <span className="inline-flex shrink-0 items-center gap-0.5 text-2xs text-muted-foreground">
              <GitForkIcon aria-hidden className="size-3" />
              <span className="sr-only">
                <T>Other jobs in the chain:</T>
              </span>
              <span className="tabular-nums">{others}</span>
            </span>
          ) : null
        }
        trailing={
          <span className="text-muted-foreground">
            <JobTime job={job} />
          </span>
        }
        meta={
          <>
            <span className={cn("shrink-0", JOB_TEXT[tone])}>{stateText(job, offline)}</span>
            {job.owner?.projectName === undefined ? null : (
              <>
                <span aria-hidden>·</span>
                <span className="inline-flex max-w-32 min-w-0 shrink-0 items-center gap-0.5">
                  <FolderIcon aria-hidden className="size-2.5 shrink-0" />
                  <span className="truncate">{job.owner.projectName}</span>
                </span>
              </>
            )}
            {line === null ? null : (
              <span className="min-w-0 flex-1 truncate text-muted-foreground/85">· {line}</span>
            )}
          </>
        }
        triggerProps={trigger(job)}
        tooltip={
          <ThreadHoverCardPopup side="left">
            <JobHoverCard job={job} offline={offline} chain={others + 1} />
          </ThreadHoverCardPopup>
        }
        endAccessory={
          onToggle === undefined ? null : (
            <Button
              variant="ghost"
              size="icon-micro"
              aria-expanded={open}
              aria-label={gt`Other jobs in the chain of “${{ name: job.name }}”`}
              onClick={onToggle}
            >
              <ChevronDownIcon
                aria-hidden
                className={cn("size-3.5 transition-transform", open && "rotate-180")}
              />
            </Button>
          )
        }
        actions={<JobMenu windowRef={windowRef} job={job} canChange={canChange} />}
      />
    </li>
  );
});
