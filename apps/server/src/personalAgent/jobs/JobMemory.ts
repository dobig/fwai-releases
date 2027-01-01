// fwai: from WORK.md, the notes the Bot kept of its work, to jobs, and back when jobs are switched
// off. The file is never rewritten: only a marked section is added to its end on the way back.
import {
  CommandId,
  MessageId,
  type OrchestrationV2ServerCommand,
  type ThreadId,
} from "@t3tools/contracts";
import { agentFacingMcpText } from "@t3tools/shared/fwaiMcpNames";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { AGENT_WORK_FILE, isUntouchedWork } from "../personalAgentFiles.ts";
import * as PersonalAgentStore from "../PersonalAgentStore.ts";
import * as JobStore from "./JobStore.ts";
import { itemsOf, type JobDetail, jobLabel, outputsOf, ownerThread } from "./jobModel.ts";

const IMPORT_KEY = "fwai-agent-jobs-import";

const readWork = Effect.fn("JobMemory.readWork")(function* (directory: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(directory, AGENT_WORK_FILE);
  return {
    file,
    // Only a file that is not there is none: one that cannot be read now may hold the Bot's work.
    text: yield* fileSystem
      .readFileString(file)
      .pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed<string | null>(null)),
      ),
  };
});

const importText = (running: ReadonlyArray<string>) =>
  agentFacingMcpText(
    [
      "[fwai: this comes from fwai, not from the user.] Your work is kept as jobs from now on, and WORK.md is no longer used. Move what is in it over, once:",
      "1. Read WORK.md here. Open a job (fwai_job op open) for each piece of work that is not finished: name, result, conditions, aliases. Add what the user asked and decided as op note with text, naming the date, and links as op output. If it waits for something, register that with op wait.",
      "2. Put what outlives a piece of work, such as standing wishes and project aliases, in MEMORY.md, and correct sentences there that speak of WORK.md.",
      "3. Leave WORK.md itself as it is, and leave finished work in it.",
      ...(running.length === 0
        ? []
        : [
            "These tasks run now; each shows up as an unfiled job once it moves, to file with op file:",
            ...running.map((line) => `- ${line}`),
          ]),
      "Then tell your user in one sentence that their work is now kept as jobs, and how many are open.",
    ].join("\n"),
  );

/**
 * Asks the Bot once to move its open work out of WORK.md. fwai does not read the file itself: it
 * was free text. Nothing to move, and nothing is asked.
 */
export const importWork = Effect.fn("JobMemory.importWork")(function* () {
  const store = yield* JobStore.JobStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { enabled, threadId, directory } = yield* (yield* PersonalAgentStore.PersonalAgentStore)
    .get;
  if (!enabled || threadId === null || directory === null) return;
  if ((yield* store.op(IMPORT_KEY)) !== null) return;
  const { text } = yield* readWork(directory);
  const { subagents } = yield* projections.getThreadRecords(threadId, ["subagents"], {
    subagentStatuses: ["pending", "running", "waiting"],
  });
  const running = subagents.flatMap(({ origin, childThreadId, title, prompt }) =>
    origin === "app_owned" && childThreadId !== null
      ? [`${title ?? prompt.slice(0, 80)} (thread ${childThreadId})`]
      : [],
  );
  if ((text !== null && text.trim() !== "" && !isUntouchedWork(text)) || running.length > 0) {
    // The id is fixed: after a crash in between, the same message is not sent twice.
    yield* orchestrator.dispatch(importCommand(threadId, running));
  }
  const at = yield* Clock.currentTimeMillis;
  yield* store.save({ ops: [{ id: IMPORT_KEY, jobId: 0, kind: "import", actor: "system", at }] });
});

const importCommand = (threadId: ThreadId, running: ReadonlyArray<string>) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(IMPORT_KEY),
    messageId: MessageId.make(IMPORT_KEY),
    threadId,
    text: importText(running),
    attachments: [],
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: "Work is kept as jobs from now on",
    },
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "server",
  }) satisfies OrchestrationV2ServerCommand;

const marker = (revision: number) => `<!-- fwai jobs, rev ${revision} -->`;
/** Comes last, so a section a crash cut off is not taken for a whole one. */
const endMarker = (revision: number) => `<!-- end of fwai jobs, rev ${revision} -->`;

const jobSection = (detail: JobDetail) => {
  const { job } = detail;
  const lines = (title: string, texts: ReadonlyArray<string>) =>
    texts.length === 0 ? [] : [`- ${title}: ${texts.join("; ")}`];
  const owner = ownerThread(detail);
  return [
    `### ${jobLabel(job.id)} ${job.body.name}`,
    `- Goal: ${job.body.result}`,
    `- Status: ${job.judgment === "parked" ? "parked" : job.state}${job.reason === null ? "" : `, ${job.reason}`}`,
    ...(owner === null ? [] : [`- Thread: ${owner}`]),
    ...lines(
      "Done means",
      itemsOf(detail, "condition")
        .filter(({ status }) => status === "unmet" || status === "met")
        .map(({ status, body }) => `${body.text}${status === "met" ? " (met)" : ""}`),
    ),
    ...lines(
      "Asked and decided",
      itemsOf(detail, "note")
        .filter(({ status, body }) => status === "active" && body.heard !== true)
        .map(({ body }) => (body.by === "user" ? JSON.stringify(body.text) : body.text)),
    ),
    ...lines(
      "Steps",
      itemsOf(detail, "step").map(
        ({ ref, status, body }) =>
          `${ref} ${status}${body.note === undefined ? "" : ` (${body.note})`}`,
      ),
    ),
    ...lines(
      "Waits for your user",
      itemsOf(detail, "question")
        .filter(({ status }) => status === "open")
        .map(({ body }) => body.text),
    ),
    ...lines(
      "Links",
      outputsOf(detail).map(({ body }) => body.url),
    ),
  ].join("\n");
};

/**
 * With jobs switched off, writes the open ones to the end of WORK.md, where the Bot looks again.
 * Once per state of the jobs, and never over what the Bot wrote there since: an earlier section
 * stays and a new one follows it.
 */
export const exportWork = Effect.fn("JobMemory.exportWork")(function* () {
  const store = yield* JobStore.JobStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const { directory } = yield* (yield* PersonalAgentStore.PersonalAgentStore).get;
  if (directory === null || !(yield* fileSystem.exists(directory))) return;
  const jobs = yield* store.details([...(yield* store.openIds), ...(yield* store.parkedIds)]);
  if (jobs.length === 0) return;
  const revision = yield* store.revision;
  const { file, text } = yield* readWork(directory);
  if (text?.includes(endMarker(revision)) === true) return;
  // Added to the end, never written over: what is there is not touched whatever happens now.
  yield* fileSystem.writeFileString(
    file,
    [
      ...(text === null || text === "" ? [] : [text.endsWith("\n") ? "" : "\n"]),
      marker(revision),
      "## Open jobs, written here when jobs were switched off",
      "",
      jobs.map(jobSection).join("\n\n"),
      "",
      endMarker(revision),
      "",
    ].join("\n"),
    { flag: "a" },
  );
});
