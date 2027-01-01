// fwai: several things the user wants kept together are a job each, on one chain. A model that hears
// "do these two together" tends to open a single one, so what they wrote is held against that once.
import { clip } from "./jobModel.ts";

const TOGETHER = new RegExp(
  [
    String.raw`放(?:在|到|进)?(?:一起|一块|一组|一处|一条)`,
    String.raw`(?:一起|一块儿?|一并|连着|接着|挨着)(?:做|办|弄|管|跟|处理|搞)`,
    String.raw`(?:归|算|编|合|并|串|连|排)(?:成|到|在|为|作|进)?(?:一起|一组|一块|一串|一条|同一组)`,
    String.raw`一条(?:任务)?链`,
    String.raw`\b(?:keep|put|group|track|do|handle|bundle|chain|run)\b[^.\n]{0,40}\btogether\b`,
    String.raw`\bas (?:one|a) group\b`,
    String.raw`\bone after (?:the other|another)\b`,
  ].join("|"),
  "iu",
);
const QUOTED_MAX = 60;

/** Where the user asks for things to be kept together, in their words; null when they do not. */
export const togetherWords = (said: string): string | null => {
  const part = said.split(/[。；;！？!?\n]+|\.(?=\s|$)/u).find((one) => TOGETHER.test(one));
  if (part === undefined) return null;
  const clause = part.split(/[，,：:]+/u).find((one) => TOGETHER.test(one)) ?? part;
  return clip(clause, QUOTED_MAX);
};

export const countAgain = (words: string) =>
  `Your user wrote ${JSON.stringify(words)}, and this opens one job. How many things in their message could be finished and handed over by themselves? Several: nothing was opened, so give each a job of its own now, all with \`together: true\` in delegate_task, which keeps them as the one group your user asked for. If one of them is open already, link them with op \`chain\`. Only one: send this same call again and it goes through; you are asked this once.`;
