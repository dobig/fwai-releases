// fwai: one of fwai Bot's jobs in full: its steps on the left; its questions, what came of it, when
// it is done, what it made and who works on it on the right.
import { isExampleJob } from "@t3tools/client-runtime/fwai/bot-jobs/exampleJobs";
import {
  type EnvironmentId,
  type FwaiJobId,
  type FwaiJobRecord,
  FwaiJobsError,
  type FwaiJobSummary,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  JOB_CONDITION_LABELS,
  JOB_CONDITION_SOURCES,
  JOB_COPY,
  JOB_SECTIONS,
  jobErrorText,
  jobHelperText,
  jobOutputText,
  jobPersonText,
  jobReasonText,
  jobSaysText,
  jobStepText,
  jobText,
  jobWithoutOwnerText,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import {
  type FwaiJobStep,
  jobOthers,
  jobOwnerName,
  jobStepBlocks,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobDetail";
import {
  type FwaiJobTone,
  jobRows,
  jobTone,
  shortChain,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobList";
import { sideThreadOpenIntentOf } from "@t3tools/client-runtime/side-thread";
import { useAtomValue } from "@effect/atom-react";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  CircleDotIcon,
  CircleIcon,
  CircleSlashIcon,
  ExternalLinkIcon,
  FileTextIcon,
  HourglassIcon,
  type LucideIcon,
  ShieldQuestionIcon,
} from "lucide-react";
import { type MouseEvent, type ReactNode, useState } from "react";

import { ApprovalText } from "../../components/chat/ApprovalText";
import { PullRequestGlyph } from "../../components/pullRequest/pullRequestIcons";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../../components/ui/dialog";
import { ScrollArea } from "../../components/ui/scroll-area";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Spinner } from "../../components/ui/spinner";
import { useOpenPrLink } from "../../lib/openPullRequestLink";
import { cn, isMacPlatform } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { useEnvironmentQuery } from "../../state/query";
import { textDirection } from "../../textDirection";
import { OfflineNotice } from "./BotJobsCard";
import { botJobs, type JobsAccess, useJobsAccess } from "./botJobsState";
import { closeJob, useBotJobsView } from "./botJobsView";
import { MoreButton } from "./CardList";
import { EXAMPLE_ACCESS, useExample, useTourPopup } from "./exampleJobs";
import { ExampleBadge } from "./ExampleNote";
import { useApplyJob, useOpenJob } from "./jobActions";
import {
  Dot,
  JOB_TEXT,
  JobStatus,
  JobTime,
  shownTone,
  useJobStateText,
  useJobTime,
} from "./JobLook";
import { JobMenu } from "./JobMenu";
import { OpenQuestions } from "./JobQuestions";
import { JobTaskAsks } from "./TaskAsks";
import { jobAsks } from "./taskAsksState";

const isJobsError = Schema.is(FwaiJobsError);
/** A list in the dialog shows this many until the user asks for the rest. */
const SHOWN = 5;
/** About four lines, the least that is worth folding. */
const LONG_TEXT = 170;

const STEP_TONES: Record<FwaiJobStep["status"], FwaiJobTone> = {
  planned: "parked",
  running: "running",
  done: "done",
  failed: "error",
  cancelled: "dropped",
  left_open: "external",
};
const OUTPUT_ICONS: Record<FwaiJobRecord["outputs"][number]["type"], typeof FileTextIcon> = {
  pr: PullRequestGlyph.pullRequest,
  issue: CircleDotIcon,
  file: FileTextIcon,
};

export function JobDialog({ windowRef }: { readonly windowRef: ScopedThreadRef }) {
  const { environmentId } = windowRef;
  const open = useBotJobsView((state) =>
    state.open?.environmentId === environmentId ? state.open.job : null,
  );
  const example = useExample(environmentId);
  return (
    <Dialog {...useTourPopup()} open={open !== null} onOpenChange={(next) => !next && closeJob()}>
      <DialogPopup
        data-bot-job-details=""
        className="flex h-[min(42rem,calc(100dvh-4rem))] max-w-[55rem] flex-col overflow-hidden"
      >
        {open === null ? null : isExampleJob(open) ? (
          example === null ? null : (
            <JobInFull windowRef={windowRef} access={EXAMPLE_ACCESS} record={example.record} />
          )
        ) : (
          <JobRecord key={open} windowRef={windowRef} environmentId={environmentId} job={open} />
        )}
      </DialogPopup>
    </Dialog>
  );
}

function JobRecord({
  windowRef,
  environmentId,
  job,
}: {
  readonly windowRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly job: FwaiJobId;
}) {
  const m = useMessages();
  const access = useJobsAccess(environmentId);
  const { data, failure, refresh } = useEnvironmentQuery(
    botJobs.record({ environmentId, input: { job } }),
    m,
  );
  if (data !== null) return <JobInFull windowRef={windowRef} access={access} record={data} />;
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-sm text-muted-foreground">
      <DialogTitle className="sr-only">
        <T>Job details</T>
      </DialogTitle>
      {access.offline ? (
        <OfflineNotice computer={access.computer} />
      ) : failure === null ? (
        <Spinner size="sm" />
      ) : (
        <>
          <p>{jobErrorText(isJobsError(failure) ? failure.reason : undefined, m)}</p>
          <Button size="sm" variant="outline" onClick={refresh}>
            {m(JOB_COPY.retry)}
          </Button>
        </>
      )}
    </div>
  );
}

interface JobInFullProps {
  readonly windowRef: ScopedThreadRef;
  readonly access: JobsAccess;
  readonly record: FwaiJobRecord;
}

function JobInFull({ windowRef, access, record }: JobInFullProps) {
  const stateText = useJobStateText();
  const { job } = record;
  const tone = shownTone(job, access.offline);
  const steps = jobStepBlocks(record).length > 0;
  return (
    <>
      <header className="relative shrink-0 border-b px-5 pt-4 pr-24 pb-3">
        <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <JobStatus tone={tone}>{stateText(job, access.offline)}</JobStatus>
          <span className="tabular-nums">#{job.id.slice(1)}</span>
          {isExampleJob(job.id) ? <ExampleBadge /> : null}
          <span className="tabular-nums">
            <JobTime job={job} />
          </span>
          {job.newActivityAfterDone === true ? (
            <span>
              <T>New activity after it was done</T>
            </span>
          ) : null}
        </div>
        <DialogTitle dir={textDirection(job.name)}>{job.name}</DialogTitle>
        {record.chain.length > 1 ? (
          <Chain windowRef={windowRef} access={access} record={record} />
        ) : null}
        <span className="absolute top-2.5 right-12">
          <JobMenu windowRef={windowRef} job={job} canChange={access.canChange} inDetails />
        </span>
      </header>
      {/* Too narrow for both, the steps follow what the user may have to answer. */}
      <div
        className={cn(
          "grid min-h-0 flex-1 max-sm:auto-rows-max max-sm:overflow-y-auto",
          steps && "sm:grid-cols-[19rem_minmax(0,1fr)]",
        )}
      >
        {steps ? (
          <div className="min-h-0 bg-muted/60 max-sm:order-2 max-sm:border-t sm:border-r dark:bg-white/[0.03]">
            <ScrollArea scrollFade>
              <Steps record={record} />
            </ScrollArea>
          </div>
        ) : null}
        <ScrollArea
          data-bot-job-body=""
          scrollFade={record.job.openQuestions === 0}
          className="min-h-0"
        >
          <Body windowRef={windowRef} access={access} record={record} />
        </ScrollArea>
      </div>
    </>
  );
}

/** The jobs before and after it, those around it first when they are many. */
function Chain({ windowRef, access, record }: JobInFullProps) {
  const gt = useGT();
  const m = useMessages();
  const [all, setAll] = useState(false);
  const { showDetails } = useOpenJob(windowRef, access.canChange);
  const { chain, job } = record;
  const near = shortChain({ ...jobRows(chain)[0]!, top: job, chain }).jobs;
  const shown = all
    ? chain
    : chain.filter(({ id }) => id === job.id || near.some((one) => one.id === id));
  const rest = chain.length - shown.length;
  return (
    <nav
      aria-label={gt`Job chain`}
      className="mt-1.5 -ml-1.5 flex max-h-28 flex-wrap items-center gap-0.5 overflow-y-auto"
    >
      {shown.map((item, index) => (
        <span key={item.id} className="inline-flex max-w-full min-w-0 items-center gap-0.5">
          {index > 0 ? (
            <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          ) : null}
          <ChainLink job={item} current={item.id === job.id} onOpen={() => showDetails(item)} />
        </span>
      ))}
      {rest > 0 || all ? (
        <Button
          size="xs"
          variant="ghost-muted"
          aria-expanded={all}
          aria-label={all ? undefined : `${m(JOB_COPY.more)}, ${m(jobText.more(rest))}`}
          onClick={() => setAll(!all)}
        >
          {m(all ? JOB_COPY.less : JOB_COPY.more)}
        </Button>
      ) : null}
    </nav>
  );
}

function ChainLink({
  job,
  current,
  onOpen,
}: {
  readonly job: FwaiJobSummary;
  readonly current: boolean;
  readonly onOpen: () => void;
}) {
  const stateText = useJobStateText();
  return (
    <Button
      size="xs"
      variant={current ? "secondary" : "ghost-muted"}
      aria-current={current ? "true" : undefined}
      onClick={onOpen}
      className="min-w-0 shrink"
    >
      <Dot tone={jobTone(job)} />
      <span className="sr-only">{stateText(job, false)}</span>
      <span className="truncate">
        #{job.id.slice(1)} {job.name}
      </span>
    </Button>
  );
}

function Body({ windowRef, access, record }: JobInFullProps) {
  const gt = useGT();
  const m = useMessages();
  const time = useJobTime();
  const stateText = useJobStateText();
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    setRetrying(true);
    await apply(job.id, { type: "go_on" });
    setRetrying(false);
  };
  const apply = useApplyJob(windowRef.environmentId);
  const openPr = useOpenPrLink(windowRef);
  const { openPlace, openThread } = useOpenJob(windowRef, access.canChange);
  const { job } = record;
  const open = record.questions.filter(({ status }) => status === "open");
  const answered = record.questions.filter(
    ({ answer, status }) => status === "answered" && answer !== undefined,
  );
  const conditions = record.conditions.filter(({ status }) => status !== "withdrawn");
  const met = conditions.filter(({ status }) => status === "met" || status === "waived").length;
  const titleOf = (threadId: string) =>
    record.people.find((person) => person.threadId === threadId)?.title ?? job.name;
  const visit = (threadId: Parameters<typeof openThread>[0], event: MouseEvent) => {
    openThread(threadId, sideThreadOpenIntentOf(event, isMacPlatform(navigator.platform)));
    closeJob();
  };
  const openOutput = (output: FwaiJobRecord["outputs"][number], event: MouseEvent<HTMLElement>) => {
    if (output.type === "file" && !/^https?:/iu.test(output.url)) {
      useRightPanelStore.getState().openFile(windowRef, output.url);
    } else {
      openPr(event, output.url);
    }
    closeJob();
  };
  const summary = record.outcome ?? job.progress;
  const asks = useAtomValue(jobAsks.ofJobAtom(windowRef.environmentId, job.id));
  /** What cannot be answered here, such as in a thread somebody else can reach. */
  const elsewhere = record.approvals.filter(({ ask }) => !asks.some(({ id }) => id === ask));
  const others = jobOthers(record);
  return (
    <div className="flex flex-col gap-6 px-6 pt-5 pb-8">
      <p className="-mb-3 flex min-w-0 text-xs text-muted-foreground">
        <span className="shrink-0 whitespace-pre">{m(JOB_COPY.task)}</span>
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              className="min-w-0 cursor-pointer truncate rounded-sm text-left font-medium text-foreground underline decoration-border underline-offset-2 outline-none hover:decoration-current focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              dir={textDirection(job.name)}
              // The tooltip takes the description's place, so it is part of the name.
              aria-label={`${job.name}, ${gt`Opens its conversation`}`}
              onClick={(event) => {
                closeJob();
                void openPlace(
                  job,
                  sideThreadOpenIntentOf(event, isMacPlatform(navigator.platform)),
                );
              }}
            />
          }
          label={job.name}
          side="bottom"
          align="start"
        >
          {job.name}
        </SharedTooltipTrigger>
      </p>
      {access.offline ? <OfflineNotice computer={access.computer} /> : null}
      <JobTaskAsks environmentId={windowRef.environmentId} job={job.id} />
      {elsewhere.map(({ threadId, since, what, whatAs, detail }) => (
        <section
          key={`${threadId}:${since}:${what}`}
          className="flex flex-wrap items-center gap-3 rounded-xl border border-border/70 p-3 text-sm"
        >
          <ShieldQuestionIcon aria-hidden className={cn("size-4", JOB_TEXT.waiting_for_user)} />
          <div className="min-w-0 flex-1">
            <p className="font-medium wrap-anywhere">{jobSaysText(what, whatAs, m)}</p>
            {detail === undefined ? null : <ApprovalText text={detail} className="my-1" />}
            <p className="text-xs text-muted-foreground">
              {gt`in “${{ title: titleOf(threadId) }}”`}
            </p>
          </div>
          <Button size="sm" variant="outline" onClick={(event) => visit(threadId, event)}>
            <T>Open thread</T>
          </Button>
        </section>
      ))}
      {open.length > 0 ? (
        <OpenQuestions
          windowRef={windowRef}
          job={job.id}
          questions={open}
          waitingSince={job.waitingSince ?? open[0]!.askedAt}
          access={access}
        />
      ) : null}
      {job.state === "error" ? (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-destructive/32 bg-destructive/4 p-3 text-sm">
          <span className="min-w-40 flex-1 wrap-anywhere">
            {jobReasonText(job, m) ?? stateText(job, false)}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={!access.canChange || retrying}
            onClick={() => void retry()}
          >
            {m(JOB_COPY.retry)}
          </Button>
        </div>
      ) : null}
      <Block
        title={
          summary === undefined
            ? gt({ context: "what the user wants from a job" })`Goal`
            : gt({ context: "what came of a job so far" })`Summary`
        }
      >
        <LongText text={summary ?? jobSaysText(record.result, record.resultAs, m)} />
      </Block>
      {record.waits.length > 0 ? (
        <Block title={m(JOB_SECTIONS.waits)}>
          <ul className="flex flex-col gap-1.5">
            {record.waits.map((wait) => (
              <li key={wait.item} className="flex items-start gap-2 text-sm">
                <HourglassIcon
                  aria-hidden
                  className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                />
                <span className="min-w-0 flex-1 wrap-anywhere">
                  {wait.url === undefined ? (
                    jobSaysText(wait.text, wait.textAs, m)
                  ) : (
                    <button
                      type="button"
                      className="cursor-pointer text-left underline decoration-border underline-offset-2 outline-none hover:decoration-current focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      onClick={(event) => {
                        openPr(event, wait.url!);
                        closeJob();
                      }}
                    >
                      {jobSaysText(wait.text, wait.textAs, m)}
                    </button>
                  )}
                </span>
                {wait.until === undefined ? null : (
                  <span className="text-xs/5 text-muted-foreground">
                    {m(jobText.until(time.upcoming(wait.until)))}
                  </span>
                )}
                {wait.stillRunning === true ? (
                  <span className="text-xs/5 text-muted-foreground">
                    <T context="something outside the app goes on">still running</T>
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </Block>
      ) : null}
      {conditions.length > 0 ? (
        <Block title={m(JOB_SECTIONS.conditions)} note={`${met}/${conditions.length}`}>
          <ul className="flex flex-col gap-1.5">
            {conditions.map((condition) => {
              const waived = condition.status === "waived";
              const Icon = waived
                ? CircleSlashIcon
                : condition.status === "met"
                  ? CircleCheckIcon
                  : CircleIcon;
              return (
                <li key={condition.item} className="flex items-start gap-2 text-sm">
                  <Icon
                    aria-hidden
                    className={cn(
                      "mt-0.5 size-4 shrink-0",
                      condition.status === "met"
                        ? "text-success-foreground"
                        : "text-muted-foreground",
                    )}
                  />
                  <span className="sr-only">{m(JOB_CONDITION_LABELS[condition.status])}</span>
                  <span className="min-w-0 flex-1 wrap-anywhere">
                    {condition.text}
                    {condition.evidence === undefined ? null : (
                      <span className="block text-xs text-muted-foreground">
                        {jobSaysText(condition.evidence, condition.evidenceAs, m)}
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 text-xs/5 text-muted-foreground">
                    {m(JOB_CONDITION_SOURCES[condition.source])}
                  </span>
                </li>
              );
            })}
          </ul>
        </Block>
      ) : null}
      {record.staleReview === true ? (
        <p className="-mt-4 text-xs text-muted-foreground">
          {record.reviewOkReason ?? gt`Code changed after review`}
        </p>
      ) : null}
      {record.outputs.length > 0 ? (
        <Block title={m(JOB_SECTIONS.outputs)}>
          <ShortList
            items={record.outputs}
            render={(output) => (
              <LinkRow
                key={output.item}
                icon={OUTPUT_ICONS[output.type]}
                name={output.text}
                note={jobOutputText(output, m)}
                onOpen={(event) => openOutput(output, event)}
              />
            )}
          />
        </Block>
      ) : null}
      {answered.length > 0 ? (
        <Block title={m(JOB_SECTIONS.answered)}>
          <ShortList
            items={answered.toReversed()}
            render={(question) => (
              <p key={question.item} className="py-0.5 text-sm wrap-anywhere">
                <span className="text-muted-foreground">
                  {question.parts
                    .map(({ text, textAs }) => jobSaysText(text, textAs, m))
                    .join(" · ")}
                </span>{" "}
                {question.answer}
              </p>
            )}
          />
        </Block>
      ) : null}
      {others.length > 0 ? (
        <Block title={gt({ context: "the agents that work on a job" })`Agents`}>
          <ShortList
            items={others}
            render={(person) => (
              <LinkRow
                key={person.threadId}
                icon={BotIcon}
                name={person.title}
                note={jobPersonText(person, m, access.offline)}
                onOpen={person.deleted === true ? null : (event) => visit(person.threadId, event)}
              />
            )}
          />
        </Block>
      ) : null}
    </div>
  );
}

function Block({
  title,
  note,
  children,
}: {
  readonly title: string;
  readonly note?: string;
  readonly children: ReactNode;
}) {
  return (
    <section>
      <h3 className="mb-1.5 flex items-baseline gap-2 text-sm font-semibold">
        {title}
        {note === undefined ? null : (
          <span className="text-xs font-normal text-muted-foreground tabular-nums">{note}</span>
        )}
      </h3>
      {children}
    </section>
  );
}

function LongText({ text }: { readonly text: string }) {
  const [whole, setWhole] = useState(false);
  return (
    <>
      <p
        className={cn(
          "text-sm leading-relaxed whitespace-pre-line wrap-anywhere",
          !whole && "line-clamp-4",
        )}
      >
        {text}
      </p>
      {text.length > LONG_TEXT || text.split("\n").length > 4 ? (
        <Button
          size="xs"
          variant="ghost-muted"
          className="-ml-2 mt-1"
          aria-expanded={whole}
          onClick={() => setWhole(!whole)}
        >
          {whole ? <T>Show less</T> : <T>Show all</T>}
        </Button>
      ) : null}
    </>
  );
}

function ShortList<Item>({
  items,
  render,
}: {
  readonly items: ReadonlyArray<Item>;
  readonly render: (item: Item) => ReactNode;
}) {
  const [all, setAll] = useState(false);
  return (
    <>
      {(all ? items : items.slice(0, SHOWN)).map(render)}
      {items.length > SHOWN ? (
        <MoreButton expanded={all} remaining={items.length - SHOWN} onToggle={() => setAll(!all)} />
      ) : null}
    </>
  );
}

function LinkRow({
  icon: Icon,
  name,
  note,
  onOpen,
}: {
  readonly icon: LucideIcon;
  readonly name: string;
  readonly note: string;
  /** Null for what is gone. */
  readonly onOpen: ((event: MouseEvent<HTMLElement>) => void) | null;
}) {
  return (
    <button
      type="button"
      disabled={onOpen === null}
      onClick={onOpen ?? undefined}
      className="-mx-2 flex h-8 w-[calc(100%+1rem)] items-center gap-2.5 rounded-lg px-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring enabled:cursor-pointer enabled:hover:bg-black/[0.035] dark:enabled:hover:bg-white/[0.08]"
    >
      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate font-medium text-foreground/80">{name}</span>
      <span className="shrink-0 text-xs text-muted-foreground">{note}</span>
      {onOpen === null ? null : (
        <ExternalLinkIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      )}
    </button>
  );
}

function Steps({ record }: { readonly record: FwaiJobRecord }) {
  const m = useMessages();
  const blocks = jobStepBlocks(record);
  const owner = jobOwnerName(record);
  const without = record.job.owner === null ? jobWithoutOwnerText(record.job, m) : null;
  return (
    <section aria-label={m(JOB_SECTIONS.steps)} className="p-2">
      {owner === null && without === null ? null : (
        <p className="truncate px-2 pt-1 pb-1.5 text-2xs text-muted-foreground">
          {owner === null ? (
            without
          ) : (
            <T>
              Owner: <Var>{owner}</Var>
            </T>
          )}
        </p>
      )}
      <ol>
        {blocks.map((block, index) => {
          const line = index < blocks.length - 1;
          if (block.kind === "step")
            return <StepRow key={block.step.id} step={block.step} line={line} />;
          if (block.kind === "folded")
            return <FoldedSteps key={`folded:${block.steps[0]!.id}`} steps={block.steps} />;
          return (
            <li key="together" className="my-1 rounded-lg border border-border/70 py-1">
              <p className="px-2 py-0.5 text-2xs/4 font-medium text-muted-foreground">
                {m(jobText.stepsAtOnce(block.steps.length))}
              </p>
              <ol>
                {block.steps.map((step) => (
                  <StepRow key={step.id} step={step} line={false} />
                ))}
              </ol>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function StepRow({ step, line }: { readonly step: FwaiJobStep; readonly line: boolean }) {
  const m = useMessages();
  const time = useJobTime();
  const waits = step.waiting === true;
  const tone = waits ? "waiting_for_user" : STEP_TONES[step.status];
  const planned = step.status === "planned" && !waits;
  const note = step.note && jobSaysText(step.note, step.noteAs, m);
  const lasted = step.startedAt === null ? null : time.lasted(step.startedAt, step.endedAt);
  return (
    <li className="relative flex items-start gap-2.5 px-2 py-1.5">
      {line ? (
        <span aria-hidden className="absolute top-7 -bottom-1 left-4 w-px bg-border" />
      ) : null}
      <span className="mt-0.5 inline-flex">
        <Dot tone={tone} />
      </span>
      <div className="min-w-0 flex-1">
        <p
          className={cn(
            "text-sm/5 wrap-anywhere",
            planned ? "text-muted-foreground" : "font-medium",
          )}
        >
          {jobSaysText(step.text, step.textAs, m)}
          {step.by === undefined ? null : (
            <Badge variant="secondary" size="sm" className="ml-1.5 align-[1px]">
              {jobHelperText(step.by, m)}
            </Badge>
          )}
        </p>
        {note === undefined ? null : (
          <SharedTooltipTrigger
            render={
              <p className="line-clamp-2 text-xs/[1.125rem] wrap-anywhere text-foreground/75" />
            }
            label={note}
            side="right"
          >
            {note}
          </SharedTooltipTrigger>
        )}
        <p className="text-2xs/4 text-muted-foreground tabular-nums">
          <span className={planned || tone === "done" ? undefined : JOB_TEXT[tone]}>
            {jobStepText(step, m)}
          </span>
          {lasted === null ? "" : ` · ${lasted}`}
          {step.attempt > 1 ? ` · ${m(jobText.attempt(step.attempt))}` : ""}
        </p>
        {step.parts.length > 0 ? (
          <ol className="-ml-2">
            {step.parts.map((part) => (
              <StepRow key={part.id} step={{ ...part, parts: [] }} line={false} />
            ))}
          </ol>
        ) : null}
      </div>
    </li>
  );
}

function FoldedSteps({ steps }: { readonly steps: ReadonlyArray<FwaiJobStep> }) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sm/5 font-medium outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.08]"
      >
        <Dot tone="done" />
        <span className="flex-1">{m(jobText.stepsDone(steps.length))}</span>
        <ChevronDownIcon
          aria-hidden
          className={cn("size-4 text-muted-foreground transition-transform", open && "rotate-180")}
        />
      </button>
      {open ? (
        <ol className="ml-2 border-l pl-1">
          {steps.map((step, index) => (
            <StepRow key={step.id} step={step} line={index < steps.length - 1} />
          ))}
        </ol>
      ) : null}
    </li>
  );
}
