// fwai: fwai Bot's jobs in SQLite. It keeps and finds them; what a change means is decided by its
// callers, which hand over whole details and get only the changed rows written.
import { type FwaiJobState, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import type { Separation } from "./jobChain.ts";
import {
  type Job,
  type JobActor,
  JobBody,
  type JobDetail,
  type JobItem,
  type JobItemKind,
  JOB_ITEMS,
  type JobJudgment,
  type JobRun,
  JobRunBody,
} from "./jobModel.ts";

export class JobStoreError extends Schema.TaggedError<JobStoreError>()("JobStoreError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Job store operation '${this.operation}' failed.`;
  }
}

export interface JobOp {
  /** Unique: the same one again changes nothing. */
  readonly id: string;
  readonly jobId: number;
  readonly kind: string;
  readonly actor: JobActor;
  readonly at: number;
  readonly before?: unknown;
  readonly result?: unknown;
}

export interface JobChange {
  readonly before: JobDetail;
  readonly after: JobDetail;
}

export interface JobCreate {
  readonly detail: JobDetail;
  readonly op: Omit<JobOp, "jobId">;
}

interface JobRow {
  readonly job_id: number;
  readonly judgment: string;
  readonly state: string;
  readonly state_reason: string | null;
  readonly state_since: number;
  readonly checked_at: number;
  readonly chain_id: number | null;
  readonly last_active_at: number;
  readonly waiting_since: number | null;
  readonly closed_at: number | null;
  readonly seen_at: number | null;
  readonly unfiled: number;
  readonly version: number;
  readonly body_json: string;
}
interface ItemRow {
  readonly item_id: number;
  readonly job_id: number;
  readonly kind: JobItemKind;
  readonly ref: string;
  readonly parent_ref: string | null;
  readonly status: string;
  readonly started_at: number | null;
  readonly ended_at: number | null;
  readonly version: number;
  readonly body_json: string;
}
interface RunRow {
  readonly job_run_id: number;
  readonly job_id: number;
  readonly step_ref: string;
  readonly role: JobRun["role"];
  readonly attempt: number;
  readonly thread_id: string;
  readonly start_key: string;
  readonly status: JobRun["status"];
  readonly started_at: number;
  readonly ended_at: number | null;
  readonly wrote_code: number;
  readonly result: string | null;
  readonly body_json: string;
}

const decodeJobBody = Schema.decodeUnknownEffect(Schema.fromJsonString(JobBody));
const encodeJobBody = Schema.encodeEffect(Schema.fromJsonString(JobBody));
const decodeRunBody = Schema.decodeUnknownEffect(Schema.fromJsonString(JobRunBody));
const encodeRunBody = Schema.encodeEffect(Schema.fromJsonString(JobRunBody));
const itemCodec = <K extends JobItemKind>(kind: K) =>
  Schema.fromJsonString(
    Schema.Struct({ status: JOB_ITEMS[kind].status, body: JOB_ITEMS[kind].body }) as Schema.Codec<
      Pick<JobItem, "status" | "body">,
      unknown
    >,
  );
const ITEM_CODECS = Object.fromEntries(
  (Object.keys(JOB_ITEMS) as Array<JobItemKind>).map((kind) => {
    const codec = itemCodec(kind);
    return [
      kind,
      { decode: Schema.decodeUnknownEffect(codec), encode: Schema.encodeEffect(codec) },
    ];
  }),
) as Record<
  JobItemKind,
  {
    readonly decode: (
      json: string,
    ) => Effect.Effect<Pick<JobItem, "status" | "body">, Schema.SchemaError>;
    readonly encode: (
      item: Pick<JobItem, "status" | "body">,
    ) => Effect.Effect<string, Schema.SchemaError>;
  }
>;

const OpJson = Schema.fromJsonString(Schema.Unknown);
const encodeOpJson = Schema.encodeEffect(OpJson);
const decodeFrom = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ from: Schema.Array(Schema.Number) })),
);
const decodeOpJson = Schema.decodeUnknownEffect(OpJson);

/** Ended jobs the panel and the list for the Bot start with. */
const RECENT = 40;
/** The ended jobs a client is sent at once. */
export const ENDED_PAGE = 50;
/** Enough for every card a window is still likely to show. */
const FILED_QUESTIONS = 50;

export class JobStore extends Context.Service<
  JobStore,
  {
    readonly detail: (jobId: number) => Effect.Effect<JobDetail | null, JobStoreError>;
    readonly details: (
      jobIds: ReadonlyArray<number>,
    ) => Effect.Effect<ReadonlyArray<JobDetail>, JobStoreError>;
    /**
     * Writes new jobs, what differs in the changed ones, and the ops, all or nothing. Returns the
     * new jobs with their numbers.
     */
    readonly save: (input: {
      readonly creates?: ReadonlyArray<JobCreate>;
      readonly changes?: ReadonlyArray<JobChange>;
      readonly ops?: ReadonlyArray<JobOp>;
    }) => Effect.Effect<ReadonlyArray<JobDetail>, JobStoreError>;
    /** Takes back a job or a run whose delegation was refused. */
    readonly forget: (input: {
      readonly jobId: number;
      readonly created: boolean;
      readonly startKey: string;
      readonly step: string | null;
      readonly opId: string;
    }) => Effect.Effect<void, JobStoreError>;
    readonly op: (
      opId: string,
    ) => Effect.Effect<{ readonly result: unknown } | null, JobStoreError>;
    /** The jobs changed by the ops whose ids start with one of `prefixes`. */
    readonly jobsOfOps: (
      prefixes: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<number>, JobStoreError>;
    /** When each of the jobs was opened: its first op. */
    readonly openedAt: (
      jobIds: ReadonlyArray<number>,
    ) => Effect.Effect<ReadonlyMap<number, number>, JobStoreError>;
    readonly jobsOfItems: (
      itemIds: ReadonlyArray<number>,
    ) => Effect.Effect<ReadonlyArray<number>, JobStoreError>;
    /** Questions of the window that turned out to belong to no job, the latest first. */
    readonly filedQuestions: Effect.Effect<ReadonlyArray<number>, JobStoreError>;
    /** The number of the last change, to tell whether the Bot's list is still true. */
    readonly revision: Effect.Effect<number, JobStoreError>;
    readonly openIds: Effect.Effect<ReadonlyArray<number>, JobStoreError>;
    readonly parkedIds: Effect.Effect<ReadonlyArray<number>, JobStoreError>;
    /** Ended jobs, the latest active first; `since` leaves older ones out. */
    readonly recentlyEnded: (input?: {
      readonly limit?: number;
      readonly since?: number;
    }) => Effect.Effect<ReadonlyArray<Job>, JobStoreError>;
    /** Jobs worth a look every minute: something runs, the Bot has the move, or it failed. */
    readonly minuteIds: (now: number) => Effect.Effect<ReadonlyArray<number>, JobStoreError>;
    /** The jobs a thread works or worked on, the latest first. */
    readonly ofThread: (
      threadId: string,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly jobId: number; readonly role: JobRun["role"] }>,
      JobStoreError
    >;
    /** The jobs a save or a taken back delegation changed, from the subscription on. */
    readonly changes: Effect.Effect<Stream.Stream<ReadonlyArray<number>>, never, Scope.Scope>;
    /** Ended jobs from `before` on, the latest active first; with `state`, one for each row. */
    readonly endedPage: (input: {
      readonly before: { readonly lastActiveAt: number; readonly id: number } | null;
      readonly state?: "done" | "unread" | "dropped" | undefined;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<Job>, JobStoreError>;
    /** Rows of the list per state, and unread: a chain is one row and has one state. */
    readonly counts: Effect.Effect<
      ReadonlyMap<FwaiJobState | "unread" | "total", number>,
      JobStoreError
    >;
    readonly threadIds: Effect.Effect<ReadonlySet<string>, JobStoreError>;
    /** Jobs that wait for an issue or a pull request no thread is linked to. */
    readonly outsideIds: Effect.Effect<ReadonlyArray<number>, JobStoreError>;
    readonly chainIds: (
      chainIds: ReadonlyArray<number>,
    ) => Effect.Effect<ReadonlyArray<number>, JobStoreError>;
    /** The jobs the user took off a chain, which the Bot may not put back. */
    readonly separations: Effect.Effect<ReadonlyArray<Separation>, JobStoreError>;
    /**
     * Ended jobs any of the terms is found in, the most terms first, then the latest active.
     * Reads every row in the time given: a month is small, and only a search asks for more.
     */
    readonly search: (input: {
      readonly terms: ReadonlyArray<string>;
      readonly since: number;
      readonly until: number;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<Job>, JobStoreError>;
    /** Dropped jobs something happened to since the Bot was last told, however long ago. */
    readonly droppedNews: Effect.Effect<ReadonlyArray<number>, JobStoreError>;
    /** Times the Bot was woken for the job after `since`. */
    readonly wakes: (
      jobId: number,
      since: number,
    ) => Effect.Effect<{ readonly count: number; readonly lastAt: number | null }, JobStoreError>;
  }
>()("t3/personalAgent/jobs/JobStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const changed = yield* PubSub.unbounded<ReadonlyArray<number>>();
  const attempt =
    (operation: string) =>
    <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, JobStoreError> =>
      Effect.mapError(effect, (cause) => new JobStoreError({ operation, cause }));

  const toJob = (row: JobRow) =>
    Effect.map(decodeJobBody(row.body_json), (body): Job => ({
      id: row.job_id,
      judgment: row.judgment as JobJudgment,
      state: row.state as Job["state"],
      reason: row.state_reason,
      stateSince: row.state_since,
      checkedAt: row.checked_at,
      chainId: row.chain_id,
      lastActiveAt: row.last_active_at,
      waitingSince: row.waiting_since,
      closedAt: row.closed_at,
      seenAt: row.seen_at,
      unfiled: row.unfiled === 1,
      version: row.version,
      body,
    }));
  const toItem = (row: ItemRow) =>
    Effect.map(
      ITEM_CODECS[row.kind].decode(row.body_json),
      ({ status, body }) =>
        ({
          id: row.item_id,
          kind: row.kind,
          ref: row.ref,
          parent: row.parent_ref,
          status,
          startedAt: row.started_at,
          endedAt: row.ended_at,
          version: row.version,
          body,
        }) as unknown as JobItem,
    );
  const toRun = (row: RunRow) =>
    Effect.map(decodeRunBody(row.body_json), (body): JobRun => ({
      id: row.job_run_id,
      role: row.role,
      step: row.step_ref === "" ? null : row.step_ref,
      attempt: row.attempt,
      threadId: ThreadId.make(row.thread_id),
      startKey: row.start_key,
      status: row.status,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      wroteCode: row.wrote_code === 1,
      result: row.result,
      body,
    }));

  const details = Effect.fn("JobStore.details")(function* (jobIds: ReadonlyArray<number>) {
    if (jobIds.length === 0) return [];
    const jobs = yield* sql<JobRow>`SELECT * FROM fwai_jobs WHERE job_id IN ${sql.in(jobIds)}`;
    const items = yield* sql<ItemRow>`
      SELECT * FROM fwai_job_items WHERE job_id IN ${sql.in(jobIds)} ORDER BY item_id`;
    const runs = yield* sql<RunRow>`
      SELECT * FROM fwai_job_runs WHERE job_id IN ${sql.in(jobIds)} ORDER BY job_run_id`;
    const byId = new Map<number, JobDetail>();
    for (const row of jobs) {
      byId.set(row.job_id, {
        job: yield* toJob(row),
        items: yield* Effect.forEach(
          items.filter((item) => item.job_id === row.job_id),
          toItem,
        ),
        runs: yield* Effect.forEach(
          runs.filter((run) => run.job_id === row.job_id),
          toRun,
        ),
      });
    }
    return jobIds.flatMap((id) => byId.get(id) ?? []);
  }, attempt("details"));

  const writeItem = Effect.fnUntraced(function* (jobId: number, item: JobItem) {
    const json = yield* ITEM_CODECS[item.kind].encode({ status: item.status, body: item.body });
    yield* sql`
      INSERT INTO fwai_job_items
        (job_id, kind, ref, parent_ref, status, started_at, ended_at, version, body_json)
      VALUES (${jobId}, ${item.kind}, ${item.ref}, ${item.parent}, ${item.status},
        ${item.startedAt}, ${item.endedAt}, ${item.version + 1}, ${json})
      ON CONFLICT (job_id, kind, ref) DO UPDATE SET
        parent_ref = excluded.parent_ref, status = excluded.status,
        started_at = excluded.started_at, ended_at = excluded.ended_at,
        version = fwai_job_items.version + 1, body_json = excluded.body_json`;
  });
  const writeRun = Effect.fnUntraced(function* (jobId: number, run: JobRun) {
    const json = yield* encodeRunBody(run.body);
    yield* sql`
      INSERT INTO fwai_job_runs
        (job_id, step_ref, role, attempt, thread_id, start_key, status, started_at, ended_at,
         wrote_code, result, body_json)
      VALUES (${jobId}, ${run.step ?? ""}, ${run.role}, ${run.attempt}, ${run.threadId},
        ${run.startKey}, ${run.status}, ${run.startedAt}, ${run.endedAt},
        ${run.wroteCode ? 1 : 0}, ${run.result}, ${json})
      ON CONFLICT (start_key) DO UPDATE SET
        job_id = excluded.job_id, step_ref = excluded.step_ref, role = excluded.role,
        attempt = excluded.attempt, status = excluded.status, started_at = excluded.started_at,
        ended_at = excluded.ended_at, wrote_code = excluded.wrote_code, result = excluded.result,
        body_json = excluded.body_json`;
  });
  const writeOp = Effect.fnUntraced(function* (op: JobOp) {
    yield* sql`
      INSERT INTO fwai_job_ops (op_id, job_id, kind, actor, at, before_json, result_json)
      VALUES (${op.id}, ${op.jobId}, ${op.kind}, ${op.actor}, ${op.at},
        ${op.before === undefined ? null : yield* encodeOpJson(op.before)},
        ${op.result === undefined ? null : yield* encodeOpJson(op.result)})`;
  });
  const writeRows = Effect.fnUntraced(function* (
    jobId: number,
    before: Pick<JobDetail, "items" | "runs">,
    after: JobDetail,
  ) {
    for (const item of after.items) if (!before.items.includes(item)) yield* writeItem(jobId, item);
    const changed = after.runs.filter((run) => !before.runs.includes(run));
    // An owner's run ends before the next one starts: only one may be running.
    for (const run of changed) if (run.status !== "running") yield* writeRun(jobId, run);
    for (const run of changed) if (run.status === "running") yield* writeRun(jobId, run);
  });

  const createJob = Effect.fnUntraced(function* ({ detail, op }: JobCreate) {
    const { job } = detail;
    const [row] = yield* sql<{ readonly job_id: number }>`
      INSERT INTO fwai_jobs (judgment, state, state_reason, state_since, checked_at, chain_id,
        last_active_at, waiting_since, closed_at, seen_at, unfiled, body_json)
      VALUES (${job.judgment}, ${job.state}, ${job.reason}, ${job.stateSince}, ${job.checkedAt},
        ${job.chainId}, ${job.lastActiveAt}, ${job.waitingSince}, ${job.closedAt}, ${job.seenAt},
        ${job.unfiled ? 1 : 0}, ${yield* encodeJobBody(job.body)})
      RETURNING job_id`;
    const id = row!.job_id;
    yield* writeRows(id, { items: [], runs: [] }, detail);
    yield* writeOp({ ...op, jobId: id });
    return id;
  });

  /** As `jobSummary` has it. */
  const UNREAD = sql`(seen_at IS NULL OR seen_at < COALESCE(closed_at, 0))`;
  /**
   * The jobs that stand for a row of the list: those on no chain, and of each chain the one whose
   * state it shows. As `jobRows` picks it (`jobList.ts` in the client runtime).
   */
  const SHOWN = sql`
    SELECT job_id, judgment, state, seen_at, closed_at FROM fwai_jobs
      WHERE judgment <> 'filed' AND chain_id IS NULL
    UNION ALL SELECT job_id, judgment, state, seen_at, closed_at FROM (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY chain_id ORDER BY
        CASE state WHEN 'waiting_for_user' THEN 0 WHEN 'error' THEN 1 WHEN 'running' THEN 2
          WHEN 'external' THEN 3 WHEN 'parked' THEN 4 WHEN 'done' THEN 5 ELSE 6 END,
        CASE state WHEN 'waiting_for_user' THEN COALESCE(waiting_since, state_since) ELSE 0 END,
        CASE WHEN state = 'done' AND NOT ${UNREAD} THEN 1 ELSE 0 END,
        CASE state WHEN 'waiting_for_user' THEN job_id ELSE -job_id END) AS place
      FROM fwai_jobs WHERE judgment <> 'filed' AND chain_id IS NOT NULL) WHERE place = 1`;
  const ids = (rows: ReadonlyArray<{ readonly job_id: number }>) => rows.map((row) => row.job_id);

  return JobStore.of({
    detail: Effect.fn("JobStore.detail")(function* (jobId) {
      return (yield* details([jobId]))[0] ?? null;
    }),
    details,
    save: Effect.fn("JobStore.save")(function* ({ creates = [], changes = [], ops = [] }) {
      const real = changes.filter(({ before, after }) => before !== after);
      if (creates.length === 0 && real.length === 0 && ops.length === 0) return [];
      const created = yield* sql.withTransaction(
        Effect.gen(function* () {
          const added = yield* Effect.forEach(creates, createJob);
          for (const { before, after } of real) {
            const { job } = after;
            // Also when only its items or runs changed: the version names the change in the log.
            yield* sql`
              UPDATE fwai_jobs SET judgment = ${job.judgment}, state = ${job.state},
                state_reason = ${job.reason}, state_since = ${job.stateSince},
                checked_at = ${job.checkedAt}, chain_id = ${job.chainId},
                last_active_at = ${job.lastActiveAt}, waiting_since = ${job.waitingSince},
                closed_at = ${job.closedAt}, seen_at = ${job.seenAt},
                unfiled = ${job.unfiled ? 1 : 0}, version = version + 1,
                body_json = ${yield* encodeJobBody(job.body)}
              WHERE job_id = ${job.id}`;
            yield* writeRows(job.id, before, after);
          }
          yield* Effect.forEach(ops, writeOp, { discard: true });
          return added;
        }),
      );
      const touched = [...created, ...real.map(({ after }) => after.job.id)];
      if (touched.length > 0) yield* PubSub.publish(changed, touched);
      return yield* details(created);
    }, attempt("save")),
    forget: Effect.fn("JobStore.forget")(function* ({ jobId, created, startKey, step, opId }) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM fwai_job_runs WHERE start_key = ${startKey}`;
          yield* sql`DELETE FROM fwai_job_ops WHERE op_id = ${opId}`;
          if (step !== null) {
            yield* sql`DELETE FROM fwai_job_items
              WHERE job_id = ${jobId} AND kind = 'step' AND ref = ${step}`;
          }
          if (!created) return;
          yield* sql`DELETE FROM fwai_job_items WHERE job_id = ${jobId}`;
          yield* sql`DELETE FROM fwai_jobs WHERE job_id = ${jobId}`;
        }),
      );
      yield* PubSub.publish(changed, [jobId]);
    }, attempt("forget")),
    op: Effect.fn("JobStore.op")(function* (opId) {
      const [row] = yield* sql<{ readonly result_json: string | null }>`
        SELECT result_json FROM fwai_job_ops WHERE op_id = ${opId}`;
      if (row === undefined) return null;
      return { result: row.result_json === null ? null : yield* decodeOpJson(row.result_json) };
    }, attempt("op")),
    jobsOfOps: Effect.fn("JobStore.jobsOfOps")(function* (prefixes) {
      const starts = prefixes.map(
        (prefix) => sql`(op_id >= ${prefix} AND op_id < ${`${prefix}\u{10ffff}`})`,
      );
      return ids(
        yield* sql<{ readonly job_id: number }>`
          SELECT DISTINCT job_id FROM fwai_job_ops WHERE ${sql.or(starts)}`,
      );
    }, attempt("jobsOfOps")),
    openedAt: Effect.fn("JobStore.openedAt")(function* (jobIds) {
      if (jobIds.length === 0) return new Map();
      const rows = yield* sql<{ readonly job_id: number; readonly at: number }>`
        SELECT job_id, at, MIN(op_seq) FROM fwai_job_ops
        WHERE job_id IN ${sql.in(jobIds)} GROUP BY job_id`;
      return new Map(rows.map(({ job_id, at }) => [job_id, at]));
    }, attempt("openedAt")),
    jobsOfItems: Effect.fn("JobStore.jobsOfItems")(function* (itemIds) {
      if (itemIds.length === 0) return [];
      return ids(
        yield* sql<{ readonly job_id: number }>`
          SELECT DISTINCT items.job_id FROM fwai_job_items items
            JOIN fwai_jobs jobs ON jobs.job_id = items.job_id AND jobs.judgment <> 'filed'
          WHERE items.item_id IN ${sql.in(itemIds)} ORDER BY items.job_id`,
      );
    }, attempt("jobsOfItems")),
    filedQuestions: sql<{ readonly job_id: number }>`
      SELECT job_id FROM fwai_jobs jobs
      WHERE judgment = 'filed' AND json_extract(body_json, '$.filedInto') IS NULL
        AND EXISTS (SELECT 1 FROM fwai_job_items items
          WHERE items.job_id = jobs.job_id AND items.kind = 'question')
      ORDER BY job_id DESC LIMIT ${FILED_QUESTIONS}`.pipe(
      Effect.map(ids),
      attempt("filedQuestions"),
      Effect.withSpan("JobStore.filedQuestions"),
    ),
    revision: sql<{
      readonly rev: number | null;
    }>`SELECT MAX(op_seq) AS rev FROM fwai_job_ops`.pipe(
      Effect.map((rows) => rows[0]?.rev ?? 0),
      attempt("revision"),
      Effect.withSpan("JobStore.revision"),
    ),
    openIds: sql<{ readonly job_id: number }>`
      SELECT job_id FROM fwai_jobs WHERE judgment = 'open' ORDER BY job_id`.pipe(
      Effect.map(ids),
      attempt("openIds"),
      Effect.withSpan("JobStore.openIds"),
    ),
    parkedIds: sql<{ readonly job_id: number }>`
      SELECT job_id FROM fwai_jobs WHERE judgment = 'parked' ORDER BY job_id`.pipe(
      Effect.map(ids),
      attempt("parkedIds"),
      Effect.withSpan("JobStore.parkedIds"),
    ),
    recentlyEnded: Effect.fn("JobStore.recentlyEnded")(function* (input = {}) {
      const rows = yield* sql<JobRow>`
        SELECT * FROM fwai_jobs
        WHERE judgment IN ('done', 'dropped') AND last_active_at >= ${input.since ?? 0}
        ORDER BY last_active_at DESC, job_id DESC LIMIT ${input.limit ?? RECENT}`;
      return yield* Effect.forEach(rows, toJob);
    }, attempt("recentlyEnded")),
    minuteIds: Effect.fn("JobStore.minuteIds")(function* (now) {
      return ids(
        yield* sql<{ readonly job_id: number }>`
          SELECT runs.job_id FROM fwai_job_runs runs
            JOIN fwai_jobs jobs ON jobs.job_id = runs.job_id AND jobs.judgment <> 'filed'
            WHERE runs.status = 'running'
          UNION SELECT job_id FROM fwai_jobs
            WHERE judgment = 'open' AND state IN ('running', 'error')
          UNION SELECT job_id FROM fwai_job_items
            WHERE kind = 'wait' AND status IN ('waiting', 'still_running')
              AND json_extract(body_json, '$.body.until') <= ${now}
          ORDER BY job_id`,
      );
    }, attempt("minuteIds")),
    ofThread: Effect.fn("JobStore.ofThread")(function* (threadId) {
      const rows = yield* sql<{ readonly job_id: number; readonly role: JobRun["role"] }>`
        SELECT job_id, role, MAX(job_run_id) AS latest FROM fwai_job_runs
        WHERE thread_id = ${threadId} GROUP BY job_id ORDER BY latest DESC`;
      return rows.map((row) => ({ jobId: row.job_id, role: row.role }));
    }, attempt("ofThread")),
    threadIds: sql<{ readonly thread_id: string }>`
      SELECT DISTINCT thread_id FROM fwai_job_runs`.pipe(
      Effect.map((rows) => new Set(rows.map((row) => row.thread_id))),
      attempt("threadIds"),
      Effect.withSpan("JobStore.threadIds"),
    ),
    outsideIds: sql<{ readonly job_id: number }>`
      SELECT job_id FROM fwai_job_items
        WHERE kind = 'wait' AND status IN ('waiting', 'still_running')
          AND json_extract(body_json, '$.body.on') IN ('issue', 'pr')
      UNION SELECT items.job_id FROM fwai_job_items items
        JOIN fwai_jobs jobs ON jobs.job_id = items.job_id AND jobs.judgment = 'open'
        WHERE items.kind = 'output' AND items.status = 'active'
          AND json_extract(items.body_json, '$.body.type') = 'pr'
          AND json_extract(items.body_json, '$.body.threadId') IS NULL
          AND COALESCE(json_extract(items.body_json, '$.body.state'), 'open') = 'open'
      ORDER BY 1`.pipe(
      Effect.map(ids),
      attempt("outsideIds"),
      Effect.withSpan("JobStore.outsideIds"),
    ),
    chainIds: Effect.fn("JobStore.chainIds")(function* (chainIds) {
      if (chainIds.length === 0) return [];
      return ids(
        yield* sql<{ readonly job_id: number }>`
          SELECT job_id FROM fwai_jobs WHERE chain_id IN ${sql.in(chainIds)} ORDER BY job_id`,
      );
    }, attempt("chainIds")),
    separations: sql<{ readonly job_id: number; readonly before_json: string }>`
      SELECT job_id, before_json FROM fwai_job_ops WHERE kind = 'apart' ORDER BY op_seq`.pipe(
      Effect.flatMap((rows) =>
        Effect.forEach(rows, (row) =>
          Effect.map(decodeFrom(row.before_json), ({ from }) => ({ job: row.job_id, from })),
        ),
      ),
      attempt("separations"),
      Effect.withSpan("JobStore.separations"),
    ),
    changes: Effect.map(PubSub.subscribe(changed), Stream.fromSubscription),
    endedPage: Effect.fn("JobStore.endedPage")(function* ({ before, state, limit }) {
      const judgments =
        state === undefined ? ["done", "dropped"] : [state === "unread" ? "done" : state];
      const at = before?.lastActiveAt ?? Number.MAX_SAFE_INTEGER;
      const id = before?.id ?? Number.MAX_SAFE_INTEGER;
      const rows = yield* sql<JobRow>`
        SELECT * FROM fwai_jobs
        WHERE judgment IN ${sql.in(judgments)} AND last_active_at <= ${at}
          AND (last_active_at < ${at} OR job_id < ${id})
          AND ${state === "unread" ? UNREAD : sql`TRUE`}
          AND ${state === undefined ? sql`TRUE` : sql`(chain_id IS NULL OR job_id IN (SELECT job_id FROM (${SHOWN})))`}
        ORDER BY last_active_at DESC, job_id DESC LIMIT ${limit}`;
      return yield* Effect.forEach(rows, toJob);
    }, attempt("endedPage")),
    counts: sql<{ readonly state: FwaiJobState | "unread" | "total"; readonly count: number }>`
      WITH shown AS (${SHOWN})
      SELECT state, COUNT(*) AS count FROM shown GROUP BY state
      UNION ALL SELECT 'unread', COUNT(*) FROM shown WHERE judgment = 'done' AND ${UNREAD}
      UNION ALL SELECT 'total', COUNT(*) FROM shown`.pipe(
      Effect.map((rows) => new Map(rows.map((row) => [row.state, row.count]))),
      attempt("counts"),
      Effect.withSpan("JobStore.counts"),
    ),
    search: Effect.fn("JobStore.search")(function* ({ terms, since, until, limit }) {
      const wanted = [...new Set(terms.map((term) => term.trim().toLowerCase()))].filter(Boolean);
      if (wanted.length === 0) return [];
      const matches = wanted.map(
        (term) => sql`
          SELECT job_id FROM fwai_jobs WHERE instr(lower(body_json), ${term}) > 0
          UNION SELECT job_id FROM fwai_job_items
            WHERE instr(lower(body_json), ${term}) > 0 OR instr(lower(ref), ${term}) > 0`,
      );
      const rows = yield* sql<JobRow & { readonly hits: number }>`
        SELECT jobs.*, (${sql.join(
          " + ",
          false,
        )(matches.map((match) => sql`(jobs.job_id IN (${match}))`))}) AS hits
        FROM fwai_jobs jobs
        WHERE jobs.judgment IN ('done', 'dropped')
          AND jobs.last_active_at BETWEEN ${since} AND ${until}
          AND hits > 0
        ORDER BY hits DESC, jobs.last_active_at DESC LIMIT ${limit}`;
      return yield* Effect.forEach(rows, toJob);
    }, attempt("search")),
    droppedNews: sql<{ readonly job_id: number }>`
      SELECT job_id FROM fwai_jobs jobs
      WHERE judgment = 'dropped' AND json_extract(body_json, '$.newActivityAt') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM fwai_job_ops ops
          WHERE ops.job_id = jobs.job_id AND ops.kind = 'wake'
            AND ops.at >= json_extract(jobs.body_json, '$.newActivityAt'))
      ORDER BY job_id`.pipe(
      Effect.map(ids),
      attempt("droppedNews"),
      Effect.withSpan("JobStore.droppedNews"),
    ),
    wakes: Effect.fn("JobStore.wakes")(function* (jobId, since) {
      const [row] = yield* sql<{ readonly count: number; readonly last_at: number | null }>`
        SELECT COUNT(*) AS count, MAX(at) AS last_at FROM fwai_job_ops
        WHERE job_id = ${jobId} AND kind = 'wake' AND at >= ${since}`;
      return { count: row?.count ?? 0, lastAt: row?.last_at ?? null };
    }, attempt("wakes")),
  });
});

export const layer = Layer.effect(JobStore, make);
