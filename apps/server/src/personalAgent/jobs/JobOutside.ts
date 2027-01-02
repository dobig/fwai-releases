// fwai: what a job reaches outside this computer: when it is dropped, what would go on by itself
// there is called off. Issues and pull requests stay as they are.
import type { ProjectId, PullRequestRef } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as IssueService from "../../issue/IssueService.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import { linkKey, type OutsideFacts, type PullRequestFacts } from "./jobFacts.ts";
import { type HaltedOutside, itemsOf, type JobDetail } from "./jobModel.ts";

const refOf = (pull: RegExpExecArray, projectId: ProjectId): PullRequestRef => ({
  projectId,
  host: pull[1]!,
  repository: pull[2]!,
  number: Number(pull[3]),
});
const parsed = (at: string | null | undefined) => {
  const time = at == null ? Number.NaN : Date.parse(at);
  return Number.isNaN(time) ? null : time;
};

const PULL = /^https?:\/\/([^/]+)\/(.+?)(?:\/-)?\/(?:pull|merge_requests)\/(\d+)/u;

export class JobOutside extends Context.Service<
  JobOutside,
  {
    /**
     * Takes the trigger labels off the job's issues and turns off auto-merge on its open pull
     * requests. `going` is what could not be stopped, by link; `halted` what was, to put it back.
     */
    readonly stop: (detail: JobDetail) => Effect.Effect<{
      readonly going: ReadonlyArray<string>;
      readonly halted: ReadonlyArray<HaltedOutside>;
    }>;
    /** Puts back what `stop` called off. Returns what could not be, by link. */
    readonly restore: (
      detail: JobDetail,
      halted: ReadonlyArray<HaltedOutside>,
    ) => Effect.Effect<ReadonlyArray<string>>;
    /**
     * The issues the job waits for and the pull requests no thread of it is linked to, as they are
     * now. `failed` when one could not be read: what is known of it stays.
     */
    readonly read: (detail: JobDetail) => Effect.Effect<{
      readonly facts: ReadonlyArray<OutsideFacts>;
      readonly failed: boolean;
    }>;
  }
>()("t3/personalAgent/jobs/JobOutside") {}

const make = Effect.gen(function* () {
  const issues = yield* IssueService.IssueService;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  /** Links are read with the sign-in and folder of the project the job's work ran in. */
  const projectOf = Effect.fn("JobOutside.projectOf")(function* (detail: JobDetail) {
    for (const { threadId } of detail.runs.toReversed()) {
      const shell = yield* projections
        .getThreadShell(threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell !== null) return Option.some(shell.projectId);
    }
    return Option.none();
  });

  const dropLabel = Effect.fn("JobOutside.dropLabel")(function* (
    detail: JobDetail,
    url: string,
    label: string,
    takenLabel: string | undefined,
  ) {
    const projectId = Option.getOrUndefined(yield* projectOf(detail));
    const { issue: _issue, writable: _writable, ...ref } = yield* issues.resolveUrl(url, projectId);
    const { labels, state } = yield* issues.detail({ ...ref, refresh: true });
    /** Someone took it up already: without its trigger that work still goes on. */
    const taken = state.category === "open" && labels.some(({ name }) => name === takenLabel);
    if (!labels.some(({ name }) => name === label)) return { going: taken };
    yield* issues.update({
      ...ref,
      labels: labels.map(({ name }) => name).filter((name) => name !== label),
    });
    return { going: taken, halted: { url, label } };
  });

  const putBack = Effect.fn("JobOutside.putBack")(function* (
    detail: JobDetail,
    { url, label }: HaltedOutside,
  ) {
    const projectId = Option.getOrUndefined(yield* projectOf(detail));
    if (label !== undefined) {
      const {
        issue: _issue,
        writable: _writable,
        ...ref
      } = yield* issues.resolveUrl(url, projectId);
      const { labels, state } = yield* issues.detail({ ...ref, refresh: true });
      // It was closed meanwhile: its automation has nothing left to do.
      if (state.category !== "open") return true;
      const names = labels.map(({ name }) => name);
      if (!names.includes(label)) yield* issues.update({ ...ref, labels: [...names, label] });
      return true;
    }
    const pull = PULL.exec(url);
    if (pull === null || projectId === undefined) return false;
    const ref = refOf(pull, projectId);
    const { state, autoMergeEnabled } = yield* pullRequests.summary(ref, { bypassCache: true });
    if (state !== "open") return false;
    if (autoMergeEnabled !== true) {
      yield* pullRequests.runAction({ ...ref, action: "enable-auto-merge" });
    }
    return true;
  });

  const stopMerging = Effect.fn("JobOutside.stopMerging")(function* (
    detail: JobDetail,
    url: string,
  ) {
    const pull = PULL.exec(url);
    const projectId = Option.getOrUndefined(yield* projectOf(detail));
    if (pull === null || projectId === undefined) return { going: false };
    const ref = refOf(pull, projectId);
    const summary = yield* pullRequests.summary(ref, { bypassCache: true });
    if (summary.state !== "open" || summary.autoMergeEnabled !== true) return { going: false };
    yield* pullRequests.runAction({ ...ref, action: "disable-auto-merge" });
    return { going: false, halted: { url } };
  });

  const readIssue = Effect.fn("JobOutside.readIssue")(function* (detail: JobDetail, url: string) {
    const projectId = Option.getOrUndefined(yield* projectOf(detail));
    const { issue: _issue, writable: _writable, ...ref } = yield* issues.resolveUrl(url, projectId);
    const { state, labels, linkedPullRequests, host } = yield* issues.detail({
      ...ref,
      refresh: true,
    });
    return {
      type: "issue",
      url,
      open: state.category === "open",
      labels: labels.map(({ name }) => name),
      pullRequests: linkedPullRequests
        .filter(({ closesIssue }) => closesIssue)
        .map((pull): PullRequestFacts => ({
          key: `${host}/${pull.repository}#${pull.number}`.toLowerCase(),
          url: pull.url,
          title: pull.title,
          state: pull.state,
          checks: null,
          mergedAt: null,
        })),
    } satisfies OutsideFacts;
  });

  const readPullRequest = Effect.fn("JobOutside.readPullRequest")(function* (
    detail: JobDetail,
    url: string,
  ) {
    const pull = PULL.exec(url);
    const projectId = Option.getOrUndefined(yield* projectOf(detail));
    if (pull === null || projectId === undefined) return null;
    const summary = yield* pullRequests.summary(refOf(pull, projectId), { bypassCache: true });
    return {
      type: "pr",
      url,
      pullRequest: {
        key: `${pull[1]}/${pull[2]}#${pull[3]}`.toLowerCase(),
        url: summary.url,
        title: summary.title,
        state: summary.state,
        checks: summary.checksState ?? null,
        mergedAt: parsed(summary.mergedAt),
      },
    } satisfies OutsideFacts;
  });

  return JobOutside.of({
    read: Effect.fn("JobOutside.read")(function* (detail) {
      const linked = new Set(
        itemsOf(detail, "output").flatMap(({ body }) =>
          body.threadId === undefined ? [] : [linkKey(body.url)],
        ),
      );
      const wanted = new Map<string, "issue" | "pr">();
      for (const { status, body } of itemsOf(detail, "wait")) {
        if (body.url === undefined || (status !== "waiting" && status !== "still_running"))
          continue;
        if (body.on === "issue") wanted.set(body.url, "issue");
        if (body.on === "pr" && !linked.has(linkKey(body.url))) wanted.set(body.url, "pr");
      }
      for (const { status, body } of itemsOf(detail, "output")) {
        const unread = body.threadId === undefined && (body.state ?? "open") === "open";
        if (status === "active" && body.type === "pr" && unread) wanted.set(body.url, "pr");
      }
      const facts: Array<OutsideFacts> = [];
      let failed = false;
      for (const [url, type] of wanted) {
        const exit: Exit.Exit<OutsideFacts | null, { readonly _tag: string }> = yield* type ===
        "issue"
          ? Effect.exit(readIssue(detail, url))
          : Effect.exit(readPullRequest(detail, url));
        if (Exit.isSuccess(exit)) {
          if (exit.value !== null) facts.push(exit.value);
          continue;
        }
        failed = true;
        yield* Effect.logInfo("a job's link could not be read", {
          job: detail.job.id,
          cause: exit.cause,
        });
      }
      return { facts, failed };
    }),
    stop: Effect.fn("JobOutside.stop")(function* (detail) {
      const going: Array<string> = [];
      const stopped: Array<HaltedOutside> = [];
      const tried = <E>(
        url: string,
        run: Effect.Effect<{ readonly going: boolean; readonly halted?: HaltedOutside }, E>,
      ) =>
        run.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("a dropped job's automation could not be stopped", {
              job: detail.job.id,
              cause,
            }).pipe(Effect.as({ going: true, halted: undefined })),
          ),
          Effect.map((result) => {
            if (result.going) going.push(url);
            if (result.halted !== undefined) stopped.push(result.halted);
          }),
        );
      for (const { body } of itemsOf(detail, "wait")) {
        if (body.on !== "issue" || body.url === undefined || body.labels?.trigger === undefined) {
          continue;
        }
        yield* tried(body.url, dropLabel(detail, body.url, body.labels.trigger, body.labels.taken));
      }
      for (const { status, body } of itemsOf(detail, "output")) {
        if (status !== "active" || body.type !== "pr" || (body.state ?? "open") !== "open")
          continue;
        yield* tried(body.url, stopMerging(detail, body.url));
      }
      return { going, halted: stopped };
    }),
    restore: Effect.fn("JobOutside.restore")(function* (detail, halted) {
      const failed: Array<string> = [];
      for (const one of halted) {
        const isBack = yield* putBack(detail, one).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("a job's automation could not be put back", {
              job: detail.job.id,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
        if (!isBack) failed.push(one.url);
      }
      return failed;
    }),
  });
});

export const layer = Layer.effect(JobOutside, make);
