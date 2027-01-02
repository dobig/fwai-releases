// fwai: fwai Bot's window is about its jobs, not about code, so no command there reaches changes, a
// terminal or a pull request, and the agents' command shows the jobs.
import { resolveThreadReferenceCopyTarget } from "@t3tools/client-runtime/thread-reference";

type Command = readonly [command: string, title: string, searchTerms: ReadonlyArray<string>];

export const withoutCodeInBotWindow = <Commands extends ReadonlyArray<Command>>(
  commands: Commands,
  titles: { readonly copyThreadReference: string; readonly agents: string },
): ReadonlyArray<Commands[number] | readonly [Commands[number][0], string, Commands[number][2]]> =>
  commands
    .filter(([command]) => command !== "review" && command !== "terminal")
    .map((command) =>
      command[0] === "copyThreadReference" || command[0] === "agents"
        ? [command[0], titles[command[0]], command[2]]
        : command,
    );

type CopyTarget = typeof resolveThreadReferenceCopyTarget;
/** What "Copy link" copies: from the Bot's window always the thread, never a pull request. */
export const botWindowCopyTarget = (
  input: Parameters<CopyTarget>[0],
  resolve: Parameters<CopyTarget>[1],
  isWindow: boolean,
): ReturnType<CopyTarget> =>
  resolveThreadReferenceCopyTarget(
    isWindow ? { threadRef: input.threadRef, title: input.title } : input,
    resolve,
  );
