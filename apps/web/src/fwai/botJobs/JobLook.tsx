// fwai: how one of fwai Bot's jobs looks in the card, the panel and in full: its dot, its state in
// words, its times and the card on hover.
import { useAtomValue } from "@effect/atom-react";
import {
  jobReasonText,
  jobStateText,
  jobText,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import { type FwaiJobTone, jobTone } from "@t3tools/client-runtime/fwai/bot-jobs/jobList";
import type { EnvironmentId, FwaiJobSummary } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  CheckIcon,
  CircleDashedIcon,
  CircleHelpIcon,
  CircleXIcon,
  FolderIcon,
  Link2Icon,
  type LucideIcon,
  TerminalIcon,
} from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import { ThreadRelationshipIcon } from "../../components/chat/ThreadRelationshipIcon";
import { ThreadHoverCard, ThreadHoverCardPopup } from "../../components/ThreadHoverCard";
import { Tooltip, TooltipTrigger } from "../../components/ui/tooltip";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import {
  formatDayAwareTimestamp,
  formatElapsedDurationLabel,
  formatRelativeTimeLabel,
  formatUpcomingTimestamp,
} from "../../timestampFormat";
import { useTouring } from "./exampleJobs";

/** The colours Lineage and the sidebar already use for the same meanings. */
export const JOB_DOT: Record<FwaiJobTone, string> = {
  running: "bg-info",
  done: "bg-success",
  error: "bg-destructive",
  waiting_for_user: "bg-amber-500 dark:bg-amber-300/90",
  stuck: "bg-amber-500 dark:bg-amber-300/90",
  external: "bg-muted-foreground",
  parked: "bg-muted-foreground/45",
  dropped: "bg-muted-foreground/45",
};
export const JOB_TEXT: Record<FwaiJobTone, string> = {
  running: "text-info",
  done: "text-success",
  error: "text-error",
  waiting_for_user: "text-amber-600 dark:text-amber-300/90",
  stuck: "text-amber-600 dark:text-amber-300/90",
  external: "text-muted-foreground",
  parked: "text-muted-foreground",
  dropped: "text-muted-foreground",
};

export function Dot({ tone }: { readonly tone: FwaiJobTone }) {
  return (
    <span aria-hidden className="inline-flex size-4 shrink-0 items-center justify-center">
      <span className={cn("size-2 rounded-full", JOB_DOT[tone])} />
    </span>
  );
}

/** Whether a job still runs is not known while its computer cannot be reached. */
export const shownTone = (job: FwaiJobSummary, offline: boolean): FwaiJobTone =>
  offline && job.state === "running" ? "external" : jobTone(job);

export function useJobStateText() {
  const m = useMessages();
  return (job: FwaiJobSummary, offline: boolean): string => jobStateText(job, m, offline);
}

const iso = (at: number) => new Date(at).toISOString();

const MINUTE = 60_000;

/** "5m ago" within the hour, then the time of day, with the day once that is another one. */
export function useJobTime() {
  const now = Date.parse(`${useNowMinute()}:00.000Z`);
  const format = useClientSettings((settings) => settings.timestampFormat);
  const m: MessageResolver = useMessages();
  return {
    at: (at: number) =>
      now - at < 60 * MINUTE
        ? formatRelativeTimeLabel(iso(at), now, m)
        : formatDayAwareTimestamp(iso(at), format, now, undefined, m),
    upcoming: (at: number) => formatUpcomingTimestamp(iso(at), format, now, undefined, m),
    /** How long something took or goes on: "4m", "3d"; null under a minute. */
    lasted: (from: number, to: number | null) =>
      (to ?? now) - from < MINUTE ? null : formatElapsedDurationLabel(iso(from), to ?? now, m),
  };
}

/** How long something has waited for the user. */
export function Waited({
  since,
  brief = false,
}: {
  readonly since: number;
  /** Only the span, where the group says what it is. */
  readonly brief?: boolean;
}) {
  const time = useJobTime();
  const m = useMessages();
  const waited = time.lasted(since, null);
  if (waited === null) return time.at(since);
  return brief ? waited : m(jobText.waited(waited));
}

/** When it was last active, or since when it waits for the user. */
export function JobTime({
  job,
  brief = false,
}: {
  readonly job: FwaiJobSummary;
  readonly brief?: boolean;
}) {
  const time = useJobTime();
  return job.state === "waiting_for_user" ? (
    <Waited since={job.waitingSince ?? job.stateSince} brief={brief} />
  ) : (
    time.at(job.lastActiveAt)
  );
}

export function JobStatus({
  tone,
  children,
}: {
  readonly tone: FwaiJobTone;
  readonly children: ReactNode;
}) {
  const Icon = tone === "done" ? CheckIcon : tone === "error" ? CircleXIcon : CircleDashedIcon;
  return (
    <span className={cn("inline-flex items-center gap-1 font-medium", JOB_TEXT[tone])}>
      <Icon aria-hidden className="size-3 shrink-0" />
      {children}
    </span>
  );
}

/** What it waits for the user to say, or what was done last. */
export function useJobLine() {
  const gt = useGT();
  const m = useMessages();
  return (job: FwaiJobSummary): string | null => {
    const reason = jobReasonText(job, m);
    if (job.state === "waiting_for_user" && reason !== null)
      return gt`Waiting for answer: ${{ question: reason }}`;
    return job.state === "error" ? (reason ?? job.progress ?? null) : (job.progress ?? reason);
  };
}

export function CardLine({
  icon: Icon,
  children,
}: {
  readonly icon: LucideIcon;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-start gap-2">
      <Icon aria-hidden className="mt-0.5 size-3 shrink-0" />
      <span className="line-clamp-4 min-w-0 wrap-anywhere">{children}</span>
    </div>
  );
}

export function JobHoverCard({
  job,
  offline,
  chain = 0,
}: {
  readonly job: FwaiJobSummary;
  readonly offline: boolean;
  /** How many jobs its chain has. */
  readonly chain?: number;
}) {
  const stateText = useJobStateText();
  const line = useJobLine()(job);
  const waits = job.state === "waiting_for_user" && job.reason !== null;
  return (
    <ThreadHoverCard title={job.name} wrapTitle>
      <div className="flex min-w-0 items-center justify-between gap-4">
        <JobStatus tone={shownTone(job, offline)}>{stateText(job, offline)}</JobStatus>
        <span className="tabular-nums">
          <JobTime job={job} />
        </span>
      </div>
      {line === null ? null : (
        <CardLine icon={waits ? CircleHelpIcon : TerminalIcon}>{line}</CardLine>
      )}
      {waits && job.progress !== undefined && job.progress !== job.reason ? (
        <CardLine icon={TerminalIcon}>{job.progress}</CardLine>
      ) : null}
      {job.owner?.projectName === undefined ? null : (
        <CardLine icon={FolderIcon}>{job.owner.projectName}</CardLine>
      )}
      {chain > 1 ? (
        <CardLine icon={Link2Icon}>
          <T>
            Chain of <Var>{chain}</Var> jobs
          </T>
        </CardLine>
      ) : null}
    </ThreadHoverCard>
  );
}

/** Opens its card on hover and when the keyboard gets to it. */
export function HoverRow({
  card,
  children,
  ...props
}: ComponentProps<typeof ThreadDetailsControl> & { readonly card: ReactNode }) {
  // It would open over the tour's bubble.
  const touring = useTouring();
  return (
    <Tooltip disabled={touring}>
      <TooltipTrigger
        delay={200}
        render={<ThreadDetailsControl size="sm" variant="ghost" part="row" {...props} />}
      >
        {children}
      </TooltipTrigger>
      <ThreadHoverCardPopup side="left">{card}</ThreadHoverCardPopup>
    </Tooltip>
  );
}

/** The provider its owner runs on, as Lineage shows a thread's, or the chain it stands for. */
export function JobIcon({
  environmentId,
  job,
  offline,
  chain = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly job: FwaiJobSummary;
  readonly offline: boolean;
  readonly chain?: boolean;
}) {
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const provider = chain
    ? undefined
    : providers.find(({ instanceId }) => instanceId === job.owner?.providerInstanceId);
  return (
    <ThreadRelationshipIcon
      driver={provider?.driver}
      provider={provider}
      providerEntries={deriveProviderInstanceEntries(providers)}
      {...(chain ? { fallbackIcon: Link2Icon } : {})}
      status={null}
      dotClassName={JOB_DOT[shownTone(job, offline)]}
    />
  );
}
