// fwai: one of fwai Bot's jobs in full: what it asks, its steps, when it counts as done, what came
// of it and who worked on it. Read again each time the job changes.
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { isExampleJob } from "@t3tools/client-runtime/fwai/bot-jobs/exampleJobs";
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
  jobOthers,
  jobOwnerName,
  jobStepBlocks,
  type FwaiJobStep,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobDetail";
import {
  FwaiJobsError,
  type EnvironmentId,
  type FwaiJobId,
  type FwaiJobRecord,
  type FwaiJobSummary,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useState, type ReactElement, type ReactNode } from "react";
import { Keyboard, Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { ListSection } from "../../components/ui/ListSection";
import { Notice } from "../../components/ui/Notice";
import { TreeRow } from "../../components/ui/TreeRow";
import {
  fileRoutePathSegments,
  resolveWorkspaceRelativeFilePath,
} from "../../features/files/filePath";
import { PullRequestGlyph } from "../../features/pull-requests/pullRequestGlyphs";
import { useNowMinuteMs } from "../../lib/clock";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { useNavigateToPullRequest } from "../../native/useOpenPullRequest";
import { useProject, useThreadShell } from "../../state/entities";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { JobsOfflineNotice } from "./BotJobsSheet";
import { botJobs, useExampleJobs, useJobsOnline } from "./botJobsState";
import {
  JobDot,
  jobDotTone,
  JobMeta,
  moreLabel,
  MoreRow,
  Tree,
  useJobWords,
  type JobDotTone,
  type TreeNode,
} from "./JobRow";
import { useTourRoom } from "../guides/tourSpots";
import { JobQuestionCard, useJobAnswering, type JobAnswering } from "./JobQuestions";
import { JobsSheetFrame } from "./JobsSheetFrame";
import { jobSpan, useJobMoment } from "./jobTime";
import { JobTaskAsks } from "./TaskAsks";
import { jobAsks } from "./taskAsksState";
import { useApplyToJob, useJobMenu, useOpenJob } from "./useJobActions";

const isJobsError = Schema.is(FwaiJobsError);
const SHOWN = 5;
const SUMMARY_LINES = 5;
const COMMAND_LINES = 4;
const numberOf = (id: FwaiJobId) => id.slice(1);

export function BotJobSheet({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId; readonly jobId: FwaiJobId }>) {
  const { environmentId } = route.params;
  // The one the reader went to from here, until another is asked for from outside.
  const [visited, setVisited] = useState({ from: route.params.jobId, jobId: route.params.jobId });
  const jobId = visited.from === route.params.jobId ? visited.jobId : route.params.jobId;
  if (isExampleJob(jobId)) return <ExampleJob environmentId={environmentId} />;
  return (
    <RealJob
      environmentId={environmentId}
      jobId={jobId}
      onShow={(job) => setVisited({ from: route.params.jobId, jobId: job })}
    />
  );
}

/** The tour's; nothing is asked of a server for it. */
function ExampleJob({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const example = useExampleJobs(environmentId);
  // Until the sheet is closed it stays what it was.
  const [record] = useState(example?.record ?? null);
  return record === null ? null : (
    <JobDetail environmentId={environmentId} record={record} online onShow={() => {}} />
  );
}

function RealJob(props: {
  readonly environmentId: EnvironmentId;
  readonly jobId: FwaiJobId;
  readonly onShow: (job: FwaiJobId) => void;
}) {
  const { environmentId, jobId } = props;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const online = useJobsOnline(environmentId);
  const { data, failure } = useEnvironmentQuery(
    botJobs.record({ environmentId, input: { job: jobId } }),
  );
  const { seen } = useOpenJob(environmentId);
  // What the list knows stands in until the job is read, and for as long as it cannot be.
  const known = useAtomValue(botJobs.listAtom(environmentId))?.jobs.get(jobId);
  const words = useJobWords(useNowMinuteMs(), online);
  const environmentLabel =
    useEnvironmentPresentation(environmentId).presentation?.entry.target.label ?? "";
  if (data !== null) {
    return (
      <JobDetail
        key={jobId}
        environmentId={environmentId}
        record={data}
        online={online}
        onShow={(job) => {
          seen(job);
          props.onShow(job.id);
        }}
      />
    );
  }
  return (
    <JobsSheetFrame
      title={gt`Job #${{ number: numberOf(jobId) }}`}
      subtitle={known?.owner?.projectName}
      menu={null}
      spot="details"
      onClose={() => navigation.goBack()}
    >
      <DetailScroll>
        {online ? null : <JobsOfflineNotice environmentLabel={environmentLabel} />}
        {known === undefined ? null : (
          <ListSection>
            <TreeRow
              level={0}
              leading={<JobDot tone={jobDotTone(known, online)} />}
              title={known.name}
              meta={
                <JobMeta
                  tone={jobDotTone(known, online)}
                  status={words(known).status}
                  notes={[words(known).time]}
                />
              }
              footer={<Muted>{known.progress ?? jobReasonText(known, m)}</Muted>}
            />
          </ListSection>
        )}
        {online ? (
          <Text textRole="footnote" className="px-4 text-foreground-muted">
            {failure !== null ? (
              jobErrorText(isJobsError(failure) ? failure.reason : undefined, m)
            ) : (
              <T>Loading…</T>
            )}
          </Text>
        ) : null}
      </DetailScroll>
    </JobsSheetFrame>
  );
}

function DetailScroll(props: { readonly children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const underTour = useTourRoom();
  return (
    <ScrollView
      className="flex-1"
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
      automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="gap-4 px-5 pt-2"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 24 + underTour }}
    >
      {props.children}
    </ScrollView>
  );
}

/**
 * What the keyboard covers of a sheet on Android, where a sheet does not make room by itself. Once
 * the sheet's content is that much shorter, the scroll view keeps the input being typed in shown.
 */
function useCoveredByKeyboard(): number {
  const [covered, setCovered] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the Android keyboard, which only tells its listeners
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const shown = Keyboard.addListener("keyboardDidShow", ({ endCoordinates }) =>
      setCovered(endCoordinates.height),
    );
    const hidden = Keyboard.addListener("keyboardDidHide", () => setCovered(0));
    return () => {
      shown.remove();
      hidden.remove();
    };
  }, []);
  return covered;
}

/** Rows of one card with a hairline between them. */
const lined = (rows: ReadonlyArray<ReactElement>) =>
  rows.map((row, index) => (
    <View
      key={row.key}
      className="border-border"
      style={index === 0 ? undefined : { borderTopWidth: StyleSheet.hairlineWidth }}
    >
      {row}
    </View>
  ));
const Muted = (props: { readonly children: ReactNode; readonly lines?: number }) => (
  <Text textRole="label" numberOfLines={props.lines} className="text-foreground-muted">
    {props.children}
  </Text>
);
const Mark = ({ name }: { readonly name: AppSymbolName }) => (
  <SymbolView name={name} size={16} tintColorClassName="accent-icon" type="monochrome" />
);

/** The command or file a permission is for; a long one in full on a tap. */
function WhatFor({ text }: { readonly text: string }) {
  const gt = useGT();
  const [whole, setWhole] = useState(false);
  return (
    <>
      <Text
        selectable
        textRole="label"
        numberOfLines={whole ? undefined : COMMAND_LINES}
        className="font-mono text-foreground"
      >
        {text}
      </Text>
      {text.length > COMMAND_LINES * 40 || text.split("\n").length > COMMAND_LINES ? (
        <Text
          accessibilityRole="button"
          suppressHighlighting
          onPress={() => setWhole((was) => !was)}
          textRole="label"
          className="pt-1 text-primary-text"
        >
          {whole ? gt`Show less` : gt`Show all`}
        </Text>
      ) : null}
    </>
  );
}

function JobDetail(props: {
  readonly environmentId: EnvironmentId;
  readonly record: FwaiJobRecord;
  readonly online: boolean;
  readonly onShow: (job: FwaiJobSummary) => void;
}) {
  const { environmentId, record, online } = props;
  const { job } = record;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const now = useNowMinuteMs();
  const environmentLabel =
    useEnvironmentPresentation(environmentId).presentation?.entry.target.label ?? "";
  const apply = useApplyToJob(environmentId);
  const menuOf = useJobMenu(environmentId);
  const { openThread, openJob } = useOpenJob(environmentId);
  const answering = useJobAnswering(environmentId, job, record.questions);
  const words = useJobWords(now, online)(job);
  const covered = useCoveredByKeyboard();
  const [retrying, setRetrying] = useState(false);
  // Until the Bot acts on it the job still says it failed.
  const [told, setTold] = useState(false);
  const retry = async () => {
    setRetrying(true);
    setTold(await apply(job, { type: "go_on" }));
    setRetrying(false);
  };
  const [wholeSummary, setWholeSummary] = useState(false);
  const tone = jobDotTone(job, online);
  const menu = menuOf(job);
  const stop = menu.find(({ id }) => id === "stop") ?? null;
  const summary = record.outcome ?? job.progress ?? jobSaysText(record.result, record.resultAs, m);
  const asks = useAtomValue(jobAsks.ofJobAtom(environmentId, job.id));
  /** What cannot be answered here, such as in a thread somebody else can reach. */
  const elsewhere = record.approvals.filter(({ ask }) => !asks.some(({ id }) => id === ask));
  const { parts } = answering;
  const many = parts.length > 1;
  const answered = record.questions.filter(({ status }) => status === "answered");

  return (
    <JobsSheetFrame
      title={gt`Job #${{ number: numberOf(job.id) }}`}
      subtitle={
        isExampleJob(job.id)
          ? gt({ context: "label on made-up data" })`Example`
          : job.owner?.projectName
      }
      menu={{
        title: m(jobText.moreActions(job.name)),
        icon: "ellipsis",
        items: menu.map(({ id, title, destructive, run }) => ({
          id,
          title,
          destructive: destructive === true,
          disabled: !online,
          onPress: run,
        })),
      }}
      spot="details"
      onClose={() => navigation.goBack()}
    >
      <View className="flex-1" style={{ paddingBottom: covered }}>
        <DetailScroll>
          {/* As tall as a finger needs, and still one line in the layout. */}
          <View className="-my-3 flex-row items-center px-4">
            <Text
              accessible={false}
              importantForAccessibility="no"
              textRole="footnote"
              className="shrink-0 text-foreground-muted"
            >
              {m(JOB_COPY.task)}
            </Text>
            <Pressable
              accessibilityRole="link"
              accessibilityLabel={`${m(JOB_COPY.task)}${job.name}`}
              accessibilityHint={gt`Opens its conversation`}
              onPress={() => void openJob(job)}
              className="min-h-11 min-w-11 shrink justify-center active:opacity-70"
            >
              <Text textRole="footnote" numberOfLines={1} className="text-primary-text">
                {job.name}
              </Text>
            </Pressable>
          </View>
          {online ? null : <JobsOfflineNotice environmentLabel={environmentLabel} />}
          <ListSection>
            <TreeRow
              level={0}
              leading={<JobDot tone={tone} />}
              title={job.name}
              meta={<JobMeta tone={tone} status={words.status} notes={[words.time]} />}
              accessibilityLabel={[job.name, words.status, words.time, summary].join(", ")}
              footer={
                <>
                  <Muted lines={wholeSummary ? undefined : SUMMARY_LINES}>{summary}</Muted>
                  {summary.length > SUMMARY_LINES * 24 ? (
                    <Text
                      accessibilityRole="button"
                      suppressHighlighting
                      onPress={() => setWholeSummary((was) => !was)}
                      textRole="label"
                      className="pt-1 text-primary-text"
                    >
                      {wholeSummary ? gt`Show less` : gt`Show all`}
                    </Text>
                  ) : null}
                </>
              }
              stop={
                stop === null
                  ? null
                  : { accessibilityLabel: stop.title, disabled: !online, onPress: stop.run }
              }
            />
          </ListSection>
          {record.chain.length > 1 ? (
            <ChainChips chain={record.chain} shown={job.id} onShow={props.onShow} />
          ) : null}
          <JobTaskAsks environmentId={environmentId} job={job.id} />
          {elsewhere.length > 0 ? (
            <ListSection title={gt`Waiting for approval`}>
              {lined(
                elsewhere.map(({ threadId, what, whatAs, detail, since }) => (
                  <TreeRow
                    key={`${threadId}:${since}`}
                    level={0}
                    leading={<JobDot tone="warning" />}
                    title={jobSaysText(what, whatAs, m)}
                    meta={
                      <Muted lines={1}>
                        {gt`in “${{
                          title:
                            record.people.find((person) => person.threadId === threadId)?.title ??
                            job.name,
                        }}”`}
                      </Muted>
                    }
                    accessibilityHint={gt`Opens its conversation`}
                    onPress={() => openThread(threadId)}
                    footer={detail === undefined ? undefined : <WhatFor text={detail} />}
                  />
                )),
              )}
            </ListSection>
          ) : null}
          {parts.map((part, index) => (
            <JobQuestionCard
              key={part.choice.id}
              answering={answering}
              part={part}
              online={online}
              title={
                many
                  ? `${index + 1}/${parts.length} ${part.choice.label}`
                  : gt`Waiting for your answer: ${{ question: part.choice.label }}`
              }
            />
          ))}
          {parts.length === 1 ? (
            <OneAnswer answering={answering} online={online} environmentLabel={environmentLabel} />
          ) : null}
          {job.state === "error" ? (
            <View className="gap-2">
              <Notice
                tone="danger"
                icon="exclamationmark.triangle"
                message={jobReasonText(job, m) ?? words.status}
              />
              {told ? (
                <Text textRole="footnote" className="px-4 text-foreground-muted">
                  <T>Asked fwai Bot to retry.</T>
                </Text>
              ) : (
                <Button
                  label={m(JOB_COPY.retry)}
                  loading={retrying}
                  disabled={!online}
                  onPress={() => void retry()}
                />
              )}
            </View>
          ) : null}
          <Steps record={record} now={now} online={online} />
          <Waits record={record} now={now} />
          <Conditions record={record} />
          <Answered questions={answered} />
          <Outputs environmentId={environmentId} record={record} />
          <Helpers record={record} online={online} onOpen={openThread} />
        </DetailScroll>
        {many ? <ManyAnswers answering={answering} online={online} /> : null}
      </View>
    </JobsSheetFrame>
  );
}

function OneAnswer(props: {
  readonly answering: JobAnswering;
  readonly online: boolean;
  readonly environmentLabel: string;
}) {
  const { answering, online } = props;
  const gt = useGT();
  const m = useMessages();
  const { question } = answering.parts[0]!;
  const sent = answering.sent.has(question.item);
  return (
    <View className="gap-2">
      <Button
        label={gt`Send`}
        tone="primary"
        fullWidth
        loading={answering.sending}
        disabled={!online || answering.ready.length === 0}
        onPress={() => answering.send()}
      />
      {online && !sent ? null : (
        <Text textRole="footnote" className="px-4 text-foreground-muted">
          {online
            ? gt({ context: "an answer" })`Sent`
            : m(jobText.offlineAnswer(props.environmentLabel))}
        </Text>
      )}
    </View>
  );
}

function ManyAnswers(props: { readonly answering: JobAnswering; readonly online: boolean }) {
  const { answering, online } = props;
  const gt = useGT();
  const m = useMessages();
  const { recommended } = answering;
  const insets = useSafeAreaInsets();
  return (
    <View
      className="flex-row flex-wrap items-center justify-end gap-2 border-t border-border px-5 pt-2.5"
      style={{ paddingBottom: Math.max(insets.bottom, 12) }}
    >
      <Muted>{m(jobText.answered(answering.answeredParts, answering.parts.length))}</Muted>
      <View className="grow flex-row flex-wrap justify-end gap-2">
        {recommended === null ? null : (
          <Button
            size="compact"
            label={m(JOB_COPY.selectRecommended)}
            disabled={!online || answering.sending}
            onPress={() => answering.change(recommended)}
          />
        )}
        <Button
          size="compact"
          label={gt`Send`}
          tone="primary"
          loading={answering.sending}
          disabled={!online || answering.ready.length === 0}
          onPress={() => answering.send()}
        />
      </View>
    </View>
  );
}

const CHIPS = 6;

function ChainChips(props: {
  readonly chain: ReadonlyArray<FwaiJobSummary>;
  readonly shown: FwaiJobId;
  readonly onShow: (job: FwaiJobSummary) => void;
}) {
  const { chain, shown } = props;
  const m = useMessages();
  const [all, setAll] = useState(false);
  // The one shown and those next to it.
  const at = chain.findIndex((job) => job.id === shown);
  const from = Math.max(0, Math.min(at - 1, chain.length - CHIPS));
  const jobs = all ? chain : chain.slice(from, from + CHIPS);
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      className="-mx-5 shrink-0 grow-0"
      contentContainerClassName="gap-2 px-5"
    >
      {chain.length > CHIPS ? (
        <Chip
          {...moreLabel(all, m(jobText.moreOnChain(chain.length - jobs.length)), m)}
          onPress={() => setAll((was) => !was)}
        />
      ) : null}
      {jobs.map((job) => (
        <Chip
          key={job.id}
          label={`#${numberOf(job.id)} ${job.name}`}
          selected={job.id === shown}
          onPress={() => props.onShow(job)}
        />
      ))}
    </ScrollView>
  );
}

const STEP_TONE: Record<FwaiJobStep["status"], JobDotTone> = {
  planned: "stopped",
  running: "working",
  done: "completed",
  failed: "failed",
  cancelled: "stopped",
  left_open: "stopped",
};

function Steps(props: {
  readonly record: FwaiJobRecord;
  readonly now: number;
  readonly online: boolean;
}) {
  const { record, now, online } = props;
  const gt = useGT();
  const m = useMessages();
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const owner = jobOwnerName(record);
  const toneOf = (step: FwaiJobStep): JobDotTone =>
    step.waiting === true
      ? "warning"
      : step.status === "running" && !online
        ? "stopped"
        : STEP_TONE[step.status];
  const span = useStepSpan(now, online);
  const nodeOf = (step: FwaiJobStep): TreeNode => ({
    key: step.id,
    active: step.status === "running" && online,
    children: step.parts.map((part) => nodeOf({ ...part, parts: [] })),
    row: (
      <TreeRow
        level={0}
        leading={<JobDot tone={toneOf(step)} />}
        title={jobSaysText(step.text, step.textAs, m)}
        meta={
          <JobMeta
            tone={toneOf(step)}
            status={jobStepText(step, m, !online)}
            notes={[
              ...span(step),
              ...(step.attempt > 1 ? [m(jobText.attempt(step.attempt))] : []),
              ...(step.by === undefined ? [] : [jobHelperText(step.by, m)]),
            ]}
          />
        }
        footer={
          step.note === undefined ? null : (
            <Muted lines={3}>{jobSaysText(step.note, step.noteAs, m)}</Muted>
          )
        }
      />
    ),
  });
  const nodes = jobStepBlocks(record).map((block): TreeNode => {
    if (block.kind === "step") return nodeOf(block.step);
    const { steps } = block;
    const key = `${block.kind}:${steps[0]!.id}`;
    if (block.kind === "together") {
      return {
        key,
        active: online,
        children: steps.map(nodeOf),
        row: (
          <TreeRow
            level={0}
            leading={<JobDot tone={online ? "working" : "stopped"} />}
            title={m(jobText.stepsAtOnce(steps.length))}
          />
        ),
      };
    }
    const open = unfolded.has(key);
    return {
      key,
      children: open ? steps.map(nodeOf) : [],
      row: (
        <TreeRow
          level={0}
          leading={<JobDot tone="completed" />}
          title={m(jobText.stepsDone(steps.length))}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          disclosure={open ? "chevron.up" : "chevron.down"}
          onPress={() =>
            setUnfolded((was) => {
              const next = new Set(was);
              if (!next.delete(key)) next.add(key);
              return next;
            })
          }
        />
      ),
    };
  });
  const head = record.job.owner === null ? jobWithoutOwnerText(record.job, m) : owner;
  if (head === null && nodes.length === 0) return null;
  return (
    <ListSection title={m(JOB_SECTIONS.steps)}>
      {head === null ? (
        nodes.map((node) => <Tree key={node.key} node={node} />)
      ) : (
        <Tree
          node={{
            key: "owner",
            active: record.job.state === "running" && online,
            children: nodes,
            row: (
              <TreeRow
                level={0}
                leading={<Mark name="robot" />}
                title={
                  owner === null
                    ? head
                    : gt({ context: "who does a job" })`Owner: ${{ name: owner }}`
                }
              />
            ),
          }}
        />
      )}
    </ListSection>
  );
}

/** How long a step took, or has taken so far. */
function useStepSpan(now: number, online: boolean) {
  const m = useMessages();
  return ({ startedAt, endedAt, status }: FwaiJobStep): ReadonlyArray<string> => {
    const until = endedAt ?? (status === "running" && online ? now : null);
    const span = startedAt === null || until === null ? null : jobSpan(until - startedAt, m);
    return span === null ? [] : [span];
  };
}

function Waits(props: { readonly record: FwaiJobRecord; readonly now: number }) {
  const m = useMessages();
  const moment = useJobMoment();
  const { waits } = props.record;
  if (waits.length === 0) return null;
  return (
    <ListSection title={m(JOB_SECTIONS.waits)}>
      {lined(
        waits.map((wait) => {
          const { url } = wait;
          return (
            <TreeRow
              key={wait.item}
              level={0}
              leading={<Mark name="clock" />}
              title={jobSaysText(wait.text, wait.textAs, m)}
              meta={
                wait.until === undefined && wait.seen === undefined ? null : (
                  <Muted lines={2}>
                    {[
                      ...(wait.until === undefined
                        ? []
                        : [m(jobText.until(moment(wait.until, props.now)))]),
                      ...(wait.seen === undefined ? [] : [jobSaysText(wait.seen, wait.seenAs, m)]),
                    ].join(" · ")}
                  </Muted>
                )
              }
              {...(url === undefined ? {} : { onPress: () => void tryOpenWebLink(url) })}
            />
          );
        }),
      )}
    </ListSection>
  );
}

function Conditions({ record }: { readonly record: FwaiJobRecord }) {
  const m = useMessages();
  const conditions = record.conditions.filter(({ status }) => status !== "withdrawn");
  if (conditions.length === 0) return null;
  const met = conditions.filter(({ status }) => status !== "unmet").length;
  return (
    <ListSection
      title={`${m(JOB_SECTIONS.conditions)} · ${met}/${conditions.length}`}
      footer={jobSaysText(record.result, record.resultAs, m)}
    >
      {lined(
        conditions.map((condition) => {
          const tone = condition.status === "unmet" ? "stopped" : "completed";
          return (
            <TreeRow
              key={condition.item}
              level={0}
              leading={<JobDot tone={tone} />}
              title={condition.text}
              meta={
                <JobMeta
                  tone={tone}
                  status={m(JOB_CONDITION_LABELS[condition.status])}
                  notes={
                    condition.source === "user" ? [m(JOB_CONDITION_SOURCES[condition.source])] : []
                  }
                />
              }
              footer={
                condition.evidence === undefined ? null : (
                  <Muted lines={3}>
                    {jobSaysText(condition.evidence, condition.evidenceAs, m)}
                  </Muted>
                )
              }
            />
          );
        }),
      )}
    </ListSection>
  );
}

/** A section's first rows, with the others one tap away. */
function Few(props: { readonly title: string; readonly rows: ReadonlyArray<ReactElement> }) {
  const { rows } = props;
  const m = useMessages();
  const [all, setAll] = useState(false);
  if (rows.length === 0) return null;
  return (
    <ListSection title={props.title}>
      {lined([
        ...(all ? rows : rows.slice(0, SHOWN)),
        ...(rows.length <= SHOWN
          ? []
          : [
              <MoreRow
                key="more"
                up={all}
                {...moreLabel(all, m(jobText.more(rows.length - SHOWN)), m)}
                onPress={() => setAll((was) => !was)}
              />,
            ]),
      ])}
    </ListSection>
  );
}

function Answered(props: { readonly questions: FwaiJobRecord["questions"] }) {
  const m = useMessages();
  return (
    <Few
      title={m(JOB_SECTIONS.answered)}
      rows={props.questions.map((question) => (
        <TreeRow
          key={question.item}
          level={0}
          leading={<Mark name="checkmark" />}
          title={question.parts.map(({ text, textAs }) => jobSaysText(text, textAs, m)).join(" ")}
          footer={<Muted>{question.answer ?? ""}</Muted>}
        />
      ))}
    />
  );
}

const OUTPUT_ICON = {
  pr: PullRequestGlyph.pullRequest,
  issue: "git.issue",
  file: "doc.text",
} as const satisfies Record<FwaiJobRecord["outputs"][number]["type"], AppSymbolName>;

function Outputs(props: { readonly environmentId: EnvironmentId; readonly record: FwaiJobRecord }) {
  const { environmentId, record } = props;
  const { owner } = record.job;
  const m = useMessages();
  const { closeSheets, openPage } = useOpenJob(environmentId);
  const thread = useThreadShell(
    owner === null ? null : { environmentId, threadId: owner.threadId },
  );
  const project = useProject(
    owner?.projectId === undefined ? null : { environmentId, projectId: owner.projectId },
  );
  const openWeb = useNavigateToPullRequest();
  const openFile = (path: string) => {
    const root = thread?.worktreePath ?? project?.workspaceRoot ?? null;
    if (owner === null) {
      void tryCopyTextWithHaptic(path, { target: "file path" });
      return;
    }
    openPage("ThreadFile", {
      environmentId,
      threadId: owner.threadId,
      path: fileRoutePathSegments(resolveWorkspaceRelativeFilePath(root, path) ?? path),
    });
  };
  return (
    <Few
      title={m(JOB_SECTIONS.outputs)}
      rows={record.outputs.map((output) => (
        <TreeRow
          key={output.item}
          level={0}
          leading={<Mark name={OUTPUT_ICON[output.type]} />}
          title={output.text}
          meta={
            <Muted lines={1}>
              {output.type === "file" ? output.url : jobOutputText(output, m)}
            </Muted>
          }
          onPress={() => {
            if (output.type === "file") return openFile(output.url);
            closeSheets();
            void openWeb(
              output.url,
              owner?.projectId === undefined ? null : { environmentId, projectId: owner.projectId },
            );
          }}
        />
      ))}
    />
  );
}

function Helpers(props: {
  readonly record: FwaiJobRecord;
  readonly online: boolean;
  readonly onOpen: ReturnType<typeof useOpenJob>["openThread"];
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <Few
      title={gt({ context: "the agents that work on a job" })`Agents`}
      rows={jobOthers(props.record).map((person) => (
        <TreeRow
          key={person.threadId}
          level={0}
          leading={<Mark name="robot" />}
          title={person.title}
          meta={<Muted>{jobPersonText(person, m, !props.online)}</Muted>}
          {...(person.deleted === true ? {} : { onPress: () => props.onOpen(person.threadId) })}
        />
      ))}
    />
  );
}
