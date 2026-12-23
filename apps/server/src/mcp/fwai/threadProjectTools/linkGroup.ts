// fwai: `fwai_link_group`: the owner's linked-thread groups, as the Links settings manage them,
// through LinkService.
import {
  LinkError,
  McpLinkGroupInput,
  McpLinkGroupResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as LinkService from "../../../link/LinkService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { required } from "./required.ts";

const LinkGroupTool = Tool.make("fwai_link_group", {
  description:
    "Manage this environment's linked-thread groups (not group chats), whose threads assign work to each other with fwai_link_assign. Changes the whole environment, not only this thread. list: groups, members, status. create: `name`, `members` (2-8 `{threadId, purpose}`). set_member: add a thread or change its `purpose` (`linkId`, `threadId`). remove_member. pause/resume new assignments, or end (dissolve) a group: `linkId`. stop_task: stop a link task (`threadId` of its requester, `taskId`) and the tasks derived from it. chain: a task chain by `chainId`.",
  parameters: McpLinkGroupInput,
  success: McpLinkGroupResult,
  failure: Schema.Union([LinkError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    LinkService.LinkService,
  ],
})
  .annotate(Tool.Title, "Manage linked-thread groups")
  .annotate(Tool.Destructive, true);

export const LinkGroupToolkit = Toolkit.make(LinkGroupTool);

const READ_ACTIONS: ReadonlySet<McpLinkGroupInput["action"]> = new Set(["list", "chain"]);

const groups = LinkService.LinkService.pipe(
  Effect.flatMap((links) => links.snapshot),
  Effect.map((snapshot) => snapshot.groups),
);

const read = McpToolAccess.reads((input: McpLinkGroupInput) =>
  Effect.gen(function* () {
    yield* readCaller();
    const links = yield* LinkService.LinkService;
    if (input.action === "chain") {
      return { chain: yield* links.getChain(yield* required(input, "chainId")) };
    }
    return { groups: yield* groups };
  }),
);

const change = McpToolAccess.writesEnvironment((input: McpLinkGroupInput) =>
  Effect.gen(function* () {
    const links = yield* LinkService.LinkService;
    const member = required(input, "threadId").pipe(
      Effect.map((threadId) => ({
        threadId,
        ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
      })),
    );
    switch (input.action) {
      case "create": {
        const { linkId } = yield* links.create({
          name: yield* required(input, "name"),
          members: yield* required(input, "members"),
        });
        return { linkId, groups: yield* groups };
      }
      case "set_member": {
        const linkId = yield* required(input, "linkId");
        const target = yield* member;
        // A purpose left out keeps the member's current one.
        const current = (yield* groups)
          .find((group) => group.linkId === linkId)
          ?.members.find(
            (entry) =>
              entry.threadId === target.threadId &&
              (input.environmentId === undefined || entry.environmentId === input.environmentId),
          );
        yield* links.setMember({
          linkId,
          ...target,
          purpose: input.purpose ?? current?.purpose ?? "",
        });
        break;
      }
      case "remove_member":
        yield* links.removeMember({ linkId: yield* required(input, "linkId"), ...(yield* member) });
        break;
      case "pause":
        yield* links.pause({ linkId: yield* required(input, "linkId") });
        break;
      case "resume":
        yield* links.resume({ linkId: yield* required(input, "linkId") });
        break;
      case "end":
        yield* links.end({ linkId: yield* required(input, "linkId") });
        break;
      default: {
        const { caller } = yield* readCaller();
        yield* links.stopTask({
          requesterThreadId: (yield* member).threadId,
          taskId: yield* required(input, "taskId"),
          stoppedBy: LinkService.agentStopper(caller?.title ?? "an agent"),
        });
      }
    }
    return { groups: yield* groups };
  }),
);

export const layer = McpToolAccess.toLayer(LinkGroupToolkit, {
  fwai_link_group: McpToolAccess.either((input) => READ_ACTIONS.has(input.action), read, change),
});
