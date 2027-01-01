// fwai: counts what the Bot looks up itself in a reply to its user, and stops the third lookup once
// before it runs: work goes to a job's agent, so the window stays free. The providers' hooks ask
// `checkLookup` for each tool call. In memory: a reply a restart carries on is not stopped.
import type { RunId } from "@t3tools/contracts";
import { agentFacingMcpText, FWAI_MCP_SERVER_NAME } from "@t3tools/shared/fwaiMcpNames";

import { jobsLive } from "./jobsLive.ts";

const LOOKUPS_BEFORE = 2;

interface Reply {
  readonly runId: RunId;
  readonly lookups: Set<string>;
  /** It delegated, or was stopped or reminded once: nothing more is counted. */
  free: boolean;
}

/** The running reply of each window that its user's own message started. */
const replies = new Map<string, Reply>();
/** Replies told once to hand work over, by the stop or by the 30-second reminder. */
const told = new Set<RunId>();

export const replyStarted = (threadId: string, runId: RunId) => {
  if (replies.get(threadId)?.runId === runId) return;
  replies.set(threadId, { runId, lookups: new Set(), free: false });
};
export const replyEnded = (threadId: string, runId: RunId) => {
  if (replies.get(threadId)?.runId === runId) replies.delete(threadId);
  told.delete(runId);
};

/** True for the one that may tell the reply to hand its work over; at most once per reply. */
export const claimHandover = (runId: RunId): boolean => {
  if (!jobsLive()) return true;
  if (told.has(runId)) return false;
  told.add(runId);
  return true;
};

export const LOOKUP_STOPPED = agentFacingMcpText(
  "[fwai: this comes from fwai, not from the user.] This call did not run: it is your third lookup in this reply. Decide now. Delegate what is left with delegate_task and its `job`, or send it to the agent of the job it belongs to, with what you found; tell the user in one sentence and end your turn. Or, if the user asked you to do this here yourself or this one call finishes it, say why in one sentence and make the call again; it will run.",
);

/** Shell, file and web tools by the names Claude's and Codex's hooks give them. */
const LOOKUP_TOOLS: ReadonlySet<string> = new Set([
  "Bash",
  "Read",
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "Glob",
  "Grep",
  "LS",
  "WebFetch",
  "WebSearch",
  "apply_patch",
  "view_image",
]);
/** As each provider names fwai's tools: Codex has a second server for its direct ones. */
const HANDS_OVER = new RegExp(
  `^mcp__${FWAI_MCP_SERVER_NAME.replaceAll("-", "[-_]")}(?:[-_]direct)?__(?:delegate_task|fwai_code_thread_send)$`,
  "u",
);

const OWN_FILES: ReadonlySet<string> = new Set([
  "MEMORY.md",
  "WORK.md",
  "AGENTS.md",
  "CLAUDE.md",
  "COLLEAGUES.md",
]);

/** One of the Bot's own files, at the top of its folder. */
const isOwnFile = (path: string, cwd: string | undefined) => {
  const plain = path.replace(/^\.\//u, "");
  if (OWN_FILES.has(plain)) return true;
  if (cwd === undefined) return false;
  const root = `${cwd.replace(/\/+$/u, "")}/`;
  return plain.startsWith(root) && OWN_FILES.has(plain.slice(root.length));
};

const READERS = new Set(["cat", "head", "tail", "wc", "ls", "sed"]);

/** A plain read of only those files; anything less clear counts as a lookup. */
const readsOwnFiles = (command: string, cwd: string | undefined) => {
  if (/[;|<>$`()\n\\]/u.test(command)) return false;
  return command.split("&&").every((part) => {
    const [reader, ...args] = part.trim().split(/\s+/u);
    if (reader === undefined || !READERS.has(reader)) return false;
    const files = args.filter((arg) => !arg.startsWith("-") && !/^['"]?[\d,$]+p?['"]?$/u.test(arg));
    return (
      files.length > 0 && files.every((file) => isOwnFile(file.replace(/^['"]|['"]$/gu, ""), cwd))
    );
  });
};

const patchesOwnFiles = (patch: string, cwd: string | undefined) => {
  const files = [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gmu)];
  return files.length > 0 && files.every(([, file]) => isOwnFile(file!.trim(), cwd));
};

const onOwnFiles = (input: unknown, cwd: string | undefined) => {
  if (typeof input === "string") return patchesOwnFiles(input, cwd);
  if (typeof input !== "object" || input === null) return false;
  const { file_path: file, command, input: patch } = input as Record<string, unknown>;
  if (typeof file === "string") return isOwnFile(file, cwd);
  const text = typeof command === "string" ? command : typeof patch === "string" ? patch : "";
  return patchesOwnFiles(text, cwd) || readsOwnFiles(text, cwd);
};

/**
 * Whether a tool call of the window may run: the reason it may not, once per reply, or null.
 * `id` tells parallel calls apart, so only the third of a batch is stopped.
 */
export const checkLookup = (call: {
  readonly threadId: string;
  readonly tool: string;
  readonly input: unknown;
  readonly id: string;
  readonly cwd?: string | undefined;
}): string | null => {
  const reply = replies.get(call.threadId);
  if (!jobsLive() || reply === undefined || reply.free) return null;
  if (HANDS_OVER.test(call.tool)) {
    reply.free = true;
    return null;
  }
  if (!LOOKUP_TOOLS.has(call.tool) || onOwnFiles(call.input, call.cwd)) return null;
  reply.lookups.add(call.id);
  if (reply.lookups.size <= LOOKUPS_BEFORE) return null;
  reply.free = true;
  return claimHandover(reply.runId) ? LOOKUP_STOPPED : null;
};

/** A lookup no hook sees before it runs, such as Codex's own web search: the next one is stopped. */
export const countLookup = (threadId: string, runId: RunId, id: string) => {
  const reply = replies.get(threadId);
  if (reply?.runId === runId && !reply.free) reply.lookups.add(id);
};

/** Windows whose Codex thread was given the hook, so its session is offered the tool it calls. */
const hooked = new Set<string>();
export const lookupHookSet = (threadId: string) => {
  hooked.add(threadId);
};
export const hasLookupHook = (threadId: string | undefined) =>
  threadId !== undefined && jobsLive() && hooked.has(threadId);
