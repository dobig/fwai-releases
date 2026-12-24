// fwai: agents list and change this environment's keyboard shortcuts.
import {
  FwaiKeybindingsInput,
  FwaiKeybindingsResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as Keybindings from "../../../keybindings.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const KeybindingsTool = Tool.make("fwai_keybindings", {
  description:
    'This environment\'s keyboard shortcuts (keybindings.json), for every client connected here. `list`: every binding with its `source`, and the commands with none. `set` gives `command` a `key` (and `when`); with `replace`, it changes that existing shortcut of the command instead of adding one. `remove` takes one shortcut off its command; a default one stays listed with `when: "false"`. `reset` returns `command` to its default shortcuts. Change shortcuts only when the user asks. Below full access the user confirms each call first (a scheduled run then fails); never in plan mode.',
  parameters: FwaiKeybindingsInput,
  success: FwaiKeybindingsResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    ThreadCommandExecutor.ThreadCommandExecutor,
    Keybindings.Keybindings,
  ],
}).annotate(Tool.Destructive, true);

export const FwaiKeybindingsToolkit = Toolkit.make(KeybindingsTool);
