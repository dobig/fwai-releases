// fwai: upstream CLI commands whose features fwai keeps off. They stay registered (and refuse
// through their own off switches) but are left out of `fwai --help`.
import { Command } from "effect/cli";

/**
 * `environment`: peer links are off (`FWAI_PEER_LINKS`), so every link is refused.
 * `feedback`: agent feedback is off (`FWAI_AGENT_FEEDBACK`); its reports would reach nobody.
 */
const UNLISTED_COMMANDS: ReadonlySet<string> = new Set(["environment", "feedback"]);

/** `command`, left out of help when fwai keeps its feature off. */
export const fwaiListed = <const Name extends string, Input, E, R, ContextInput>(
  command: Command.Command<Name, Input, ContextInput, E, R>,
): Command.Command<Name, Input, ContextInput, E, R> =>
  UNLISTED_COMMANDS.has(command.name) ? Command.unlisted(command) : command;

/** Command paths (`t3 environment link`) without the ones help leaves out. */
export const withoutUnlistedCommands = (paths: ReadonlyArray<string>): ReadonlyArray<string> =>
  paths.filter((path) => !UNLISTED_COMMANDS.has(path.split(" ")[1] ?? ""));
