// fwai: an agent asks the user what another card of the job asks them already. fwai Bot, not the
// words, says when two questions are one (`same` on `fwai_job`'s answer); the agent whose request
// it closes gets this in place of an answer.
import { agentFacingMcpText } from "@t3tools/shared/fwaiMcpNames";

/** What the agent gets in place of an answer; `title` is the task that asks it on the other card. */
export const repeatText = (title: string | null) =>
  agentFacingMcpText(
    `[fwai, not your user] No answer: your user has this question on another card already${title === null ? "" : `, asked by the task ${JSON.stringify(title)}`}, and what they answer there goes to whoever asked it. Leave it to them. Do not ask it again in other words and do not answer for them. Go on with what else there is, or end your turn. If you meant something else, ask that, and say what it is about.`,
  );
