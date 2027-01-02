// fwai: the tools fwai Bot's jobs are worked with: two for its window, one for a job's owner.
import {
  FwaiJobInput,
  FwaiJobReadInput,
  FwaiJobRefusal,
  FwaiJobResult,
  FwaiJobStepsInput,
  FwaiJobStepsResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as JobService from "../../../personalAgent/jobs/JobService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { agentWindowOnly, jobOwnerOnly } from "../agentWindowTool.ts";

const dependencies = [McpInvocationContext.McpInvocationContext, JobService.JobService];
const failure = Schema.Union([FwaiJobRefusal, OrchestratorMcpFailure]);

const JobTool = Tool.make("fwai_job", {
  description: [
    "fwai Bot's window only. Change jobs; all `ops` or none. Every op but open and ask names `job`.",
    "open name,result,conditions,aliases (without delegating). edit name,result,aliases.",
    "check: you looked at the owner's result; `steps` closes what it left open.",
    "ask text,options (what they pick from): before you ask your user, also while you go on working, and without `job` where it is about none; fwai shows the card if they were not shown one. For a merge, a push, a deploy, a message to others or anything else that cannot be taken back, with `consent`: the one option that means yes, word for word, and what exactly it allows. What they write counts as much as a pick: pass it on whole and do not ask again; what you say of it does not. Your user telling you that somebody else agreed (小李看过，说可以合了) is their yes too; asking what you think of it is not. Asked again for what they said yes to, read the job first: answer it with their words as `quote` where their yes, by when they said it and what came of the job since, covers this very one (a retry of the same does; a yes before a merge that was then done usually does not cover work added after it), else leave it to them. A question that in fact asks for such a yes, marked or not, you answer yes to only with their words. answer item,quote (their words, whatever they say to it). Which job and which card they answer is yours to judge, and fwai records it as you say: look first at what they had just been asked (fwai_jobs says it in the turn they wrote), then at names. A word that is also in another job's name is not that job (测试过了，合吧 after a merge card: the checks passed); a job they name in full is that job. Several asked at once and you cannot tell: ask once, with the names in full, never guess, above all for a merge, push, deploy, send or drop. One message of several (都合, 前两个合，第三个先别): each its own. Words they wrote before a job was opened (以后检查过了都直接合) can be its too: fwai says when. as withdrawn: no answer needed. item,same: two open cards of one job ask one thing, in any words (fwai_job_read says who asked each): `item` closes and `same` waits for your user, so keep the one asked lowest down, which needs the answer, over yours or its owner's; two that are only alike (网页标题改短吗？/ 手机标题改短吗？) both stay. ask with item: one on record already, under its number.",
    "wait url (issue or pull request; labels, hours until it counts as stuck), until (date) or to (job); with item: stop waiting.",
    "note quote (your user's words) or text (your decision); item: what it replaces. Their words you put on the wrong job: item, as withdrawn, to (the job they are of), text (why), with a note of them on `to` in the same call; the owner is told, and the history keeps it.",
    'condition text,proof (quote: your user\'s words that set it); or item with as met (text: the proof), waived (quote) or withdrawn (text: why; quote for one your user set, also where the record calls it yours). `proof` merged: fwai ticks it once the pull requests are merged with no check failing, and that proves no more: "merged, then the page looks right" is bot (the default, ticked by you with what you saw) or two conditions; user: your user. In `conditions`, `byUser` marks one your user set.',
    "output url,text. link to: related.",
    "chain to: same matter, one after the other; unchain. With quote when your user said so.",
    "review_ok text: why a change after the review needs no new one.",
    "file an unfiled job: to (job), or as job or none.",
    "close as done (text: how it ended). reopen text,proof,item (condition not met).",
    'close as parked or dropped, and reopen of such a job, need your user\'s word. Any words will do: 这个不要了, 它先别做了, drop that one. Do it at once, without asking back: `quote` all they wrote in the message you answer, `why`: how you know which job and what they want. You judge what they mean: a question can ask for it too (这个先别做了行吗？), and one that truly asks you answer first; a condition ("if it is not done today"), what somebody else said, or an order they take back is none; "put it aside" is parked, not dropped. Unsure which job or what: ask first, never guess.',
  ].join("\n"),
  parameters: FwaiJobInput,
  success: FwaiJobResult,
  failure,
  failureMode: "return",
  dependencies: [...dependencies, ThreadManagementService.ThreadManagementService],
})
  .annotate(Tool.Title, "Update jobs")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, agentWindowOnly);

const JobReadTool = Tool.make("fwai_job_read", {
  description:
    "fwai Bot's window only. Read jobs in full by `ids`, before you act on them, or `find` ended ones.",
  parameters: FwaiJobReadInput,
  success: Schema.Struct({ jobs: Schema.String }),
  failure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read jobs")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, agentWindowOnly);

const JobStepsTool = Tool.make("fwai_job_steps", {
  description:
    "Record the steps of the job you own: the plan first, then each step when it starts and when it ends. Returns the steps still open and what the user asked since.",
  parameters: FwaiJobStepsInput,
  success: FwaiJobStepsResult,
  failure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Record job steps")
  // It writes only the owner's own report, so plan and read-only modes never ask about it.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, jobOwnerOnly);

export const JobToolkit = Toolkit.make(JobTool, JobReadTool, JobStepsTool);
