import { DEFAULT_CHAT_BOT_MACHINE_CEILING, type FwaiPermissionId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { GROUP_SCHEDULE_TOOLS } from "../../../chatBot/groupScheduleTools.ts";
import { standardBotPermissions } from "../groupChatPermissions.ts";
import { NO_CARD_TEXT } from "../permissions/modeDecision.ts";
import {
  TOOL_PERMISSIONS,
  callShapes,
  requiredPermissions,
} from "../permissions/toolPermissions.ts";
import { type CallerView, type ToolEntry, lookupTool, lookupTools } from "./lookup.ts";

const owner = (
  runtimeMode: "approval-required" | "full-access" = "full-access",
  more: { interactionMode?: "plan" | "default"; unattended?: boolean } = {},
): CallerView => ({
  kind: "owner",
  disabled: new Set(),
  originClient: true,
  providerInstanceId: "codex",
  environmentId: "environment-1",
  cloudEnvironment: false,
  modes: {
    runtimeMode,
    interactionMode: more.interactionMode ?? "default",
    unattended: more.unattended ?? false,
  },
  subagent: false,
  broadestRuntimeMode: undefined,
  readOnly: false,
});

const bot = (
  fwai: ReadonlyArray<FwaiPermissionId>,
  more: {
    requestable?: boolean;
    ceiling?: ReadonlyArray<FwaiPermissionId>;
    subagent?: boolean;
    reachesElsewhere?: (name: string, args: Record<string, unknown>) => boolean;
  } = {},
): CallerView => ({
  kind: "groupBot",
  disabled: new Set(),
  modesUnreadable: false,
  mainRun: more.subagent !== true,
  scheduled: false,
  held: { chat: standardBotPermissions().chat, fwai: new Set(fwai), requestable: true },
  requestable: more.requestable ?? true,
  ceiling: new Set(more.ceiling ?? DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai),
  runtimeMode: "full-access",
  interactionMode: "default",
  unattended: false,
  subagent: more.subagent ?? false,
  reachesElsewhere: more.reachesElsewhere ?? (() => false),
});

const collaborator: CallerView = { ...owner(), kind: "collaborator" } as CallerView;
const client = (readOnly: boolean, runtimeMode: "approval-required" | "full-access") =>
  ({
    ...owner(runtimeMode, readOnly ? { interactionMode: "plan" } : {}),
    kind: "client",
    readOnly,
    originClient: false,
    providerInstanceId: undefined,
  }) as CallerView;

const ids = (entry: ToolEntry, index = 0) =>
  entry.calls?.[index]?.permissions.map((permission) => permission.permission);
const statuses = (entry: ToolEntry, index = 0) =>
  Object.fromEntries(
    entry.calls?.[index]?.permissions.map((one) => [one.permission, one.status]) ?? [],
  );

describe("fwai_tool_permissions", () => {
  it("reports what every tool and action needs, as the gates count it", () => {
    const callers = [owner(), bot([])];
    for (const [name, rule] of Object.entries(TOOL_PERMISSIONS)) {
      if (rule.outsideIam === true) continue;
      const write = rule.readsWithout?.arguments[0];
      const shapes = callShapes(name).flatMap((shape) =>
        write === undefined ? [shape] : [shape, { ...shape, [write]: {} }],
      );
      for (const shape of shapes) {
        const needed = [...(requiredPermissions(name, shape) ?? [])].toSorted();
        expect(needed.length, `${name} ${JSON.stringify(shape)}`).toBeGreaterThan(0);
        for (const caller of callers) {
          // A group run's own schedule tools are counted on the group side.
          if (
            caller.kind === "groupBot" &&
            (GROUP_SCHEDULE_TOOLS.has(name) || name === "run_scheduled_task_now")
          ) {
            continue;
          }
          const asked = lookupTool(caller, { name, arguments: shape });
          expect(ids(asked)?.toSorted(), `${name} ${JSON.stringify(shape)}`).toEqual(needed);
        }
        // Listed per action, each action's entry says the same.
        const listed = lookupTool(owner(), { name });
        const action = typeof shape.action === "string" ? shape.action : undefined;
        const branch = rule.branch;
        const entry = listed.calls?.find(
          (call) =>
            (action === undefined ? call.actions === undefined : call.actions?.includes(action)) &&
            (branch === undefined || call.branch?.value === shape[branch.argument]) &&
            (write === undefined ||
              call.form?.kind === (shape[write] === undefined ? "read" : "write")),
        );
        expect(
          entry?.permissions.map((one) => one.permission).toSorted(),
          `${name} ${JSON.stringify(shape)} listed`,
        ).toEqual(needed);
      }
    }
  });

  it("groups a tool's actions that need the same", () => {
    const queue = lookupTool(owner(), { name: "t3_queue" });
    expect(
      queue.calls?.map((call) => [call.actions?.length, ids({ tool: "", calls: [call] })]),
    ).toEqual([
      [2, ["fwai.threads.read"]],
      [8, ["fwai.threads.message"]],
    ]);
  });

  it("takes the names agents see, and says what it does not know", () => {
    expect(ids(lookupTool(owner(), { name: "fwai_code_theme_set" }))).toEqual([
      "fwai.environment.configure",
    ]);
    expect(lookupTool(owner(), { name: "fwai_code_nope" }).error).toContain("No tool");
    expect(lookupTool(owner(), { name: "t3_queue", action: "explode" }).error).toContain(
      "Its actions: list, read",
    );
  });

  it("lists what an argument adds when the call was looked up without it", () => {
    const merge = lookupTool(owner(), { name: "preview_act" });
    expect(
      merge.calls?.[0]?.moreWith?.some((more) =>
        more.permissions.some((one) => one.permission === "fwai.secrets.use"),
      ),
    ).toBe(true);
  });

  describe("a group bot", () => {
    it("holds, may ask for, may ask past the ceiling for, or may never ask for each", () => {
      const read = lookupTool(bot(["fwai.environment.read"]), { name: "t3_theme_read" });
      expect(statuses(read)).toEqual({ "fwai.environment.read": "held" });
      expect(read.calls?.[0]?.status).toBe("runs");

      const set = lookupTool(bot([], { ceiling: [] }), { name: "t3_theme_set" });
      expect(statuses(set)).toEqual({ "fwai.environment.configure": "aboveCeiling" });
      expect(set.calls?.[0]?.status).toBe("missing");
      expect(set.calls?.[0]?.permissions[0]?.highRisk).toBe(true);

      // The default ceiling holds every permission a bot may ask for.
      const within = lookupTool(bot([]), { name: "t3_theme_set" });
      expect(statuses(within)).toEqual({ "fwai.environment.configure": "requestable" });

      const standard = lookupTool(bot([], { requestable: false }), { name: "t3_theme_set" });
      expect(statuses(standard)).toEqual({ "fwai.environment.configure": "notRequestable" });

      const never = lookupTool(bot([]), { name: "t3_workflow_stop" });
      expect(statuses(never)).toEqual({ "fwai.workflows.run": "notRequestable" });
      expect(never.calls?.[0]?.status).toBe("refused");
    });

    it("can always look tools up, and is told how to ask by the names it sees", () => {
      const answer = lookupTools(bot([]), [{ name: "fwai_tool_permissions" }]);
      expect(answer.caller).toBe("groupBot");
      expect(answer.hint).toContain("fwai_code_permission_request");
      expect(answer.hint).not.toContain(" fwai_permission_request");
      expect(answer.tools[0]?.calls?.[0]).toMatchObject({
        status: "runs",
        note: "This tool is always available.",
      });
      // Its true standing, not one made up because the tool always runs.
      expect(statuses(answer.tools[0]!)).toEqual({ "fwai.tools.discover": "requestable" });
      const cannot = lookupTools(bot([], { requestable: false }), [{ name: "t3_theme_set" }]);
      expect(cannot.hint).toBe("This request cannot ask your owner for permissions.");
    });

    it("keeps the group's tasks to the group, and their webhooks to the owner", () => {
      const tasks = lookupTool(bot([]), { name: "schedule_task" });
      const webhook = tasks.calls?.find((call) => call.actions?.includes("webhook_deliveries"));
      expect(webhook).toMatchObject({ status: "refused" });
      expect(webhook?.reason).toContain("only the environment's owner sees or rotates its webhook");
      expect(statuses({ tool: "", calls: [webhook!] })).toEqual({
        "fwai.schedules.webhook": "notRequestable",
      });
      const save = tasks.calls?.find((call) => call.actions?.includes("save"));
      expect(save?.status).toBe("runs");
      expect(save?.note).toContain("modelSelection, workspace, deliveryId");
      expect(save?.moreWith).toEqual([
        expect.objectContaining({
          argument: "enabled",
          value: false,
          permissions: [expect.objectContaining({ permission: "chat.schedules.manage" })],
        }),
      ]);
      expect(
        lookupTool(bot([]), { name: "schedule_task", arguments: { workspace: "x" } }).calls?.[0]
          ?.status,
      ).toBe("refused");
    });

    it("judges an added AI's thread as its own reach, as the gate does", () => {
      const elsewhere = (_name: string, args: Record<string, unknown>) =>
        args.threadId !== undefined;
      const base = bot([], { reachesElsewhere: elsewhere }) as Extract<
        CallerView,
        { kind: "groupBot" }
      >;
      const adder = {
        ...base,
        held: { ...base.held, chat: new Set([...base.held.chat, "chat.bots.add" as const]) },
      };
      const add = lookupTool(adder, {
        name: "fwai_chat_add_bot",
        arguments: { threadId: "other" },
      });
      expect(add.calls?.[0]?.status).toBe("confirm");
    });

    it("never asks for the group side on the owner's own group tools", () => {
      const bind = lookupTool(bot([]), { name: "fwai_group_ai", action: "bind" }).calls?.[0];
      expect(bind?.status).toBe("refused");
      expect(statuses({ tool: "", calls: [bind!] })).toEqual({ "chat.bots.add": "notRequestable" });
    });

    it("does not offer what its owner declined for a while, and says until when", () => {
      const base = bot([]) as Extract<CallerView, { kind: "groupBot" }>;
      const until = "2027-01-22T00:00:00.000Z";
      const snoozed = {
        ...base,
        held: { ...base.held, snoozed: new Map([["fwai.pulls.merge" as const, until]]) },
      };
      const merge = lookupTool(snoozed, { name: "pull_request_merge" }).calls?.[0];
      expect(merge?.permissions).toContainEqual(
        expect.objectContaining({
          permission: "fwai.pulls.merge",
          status: "notRequestable",
          snoozedUntil: until,
        }),
      );
      expect(statuses(lookupTool(base, { name: "pull_request_merge" }))).toEqual({
        "fwai.pulls.merge": "requestable",
      });
      // One that no ask could give here anyway says nothing of the snooze.
      const bind = lookupTool(
        { ...base, held: { ...base.held, snoozed: new Map([["chat.bots.add" as const, until]]) } },
        { name: "fwai_group_ai", action: "bind" },
      ).calls?.[0];
      expect(bind?.permissions[0]).not.toHaveProperty("snoozedUntil");
    });

    it("refuses what a delegated task is not offered", () => {
      const task = bot([], { subagent: true });
      expect(lookupTool(task, { name: "fwai_chat_mention" }).calls?.[0]?.status).toBe("refused");
      expect(lookupTool(task, { name: "list_scheduled_tasks" }).calls?.[0]?.status).toBe("refused");
      expect(lookupTool(task, { name: "fwai_chat_history" }).calls?.[0]?.status).toBe("runs");
    });

    it("refuses a permission request when the run cannot ask", () => {
      expect(
        lookupTool(bot([], { requestable: false }), { name: "fwai_permission_request" }).calls?.[0]
          ?.status,
      ).toBe("refused");
    });
  });

  it("shows a tool that reads without arguments both ways", () => {
    const configure = lookupTool(owner(), { name: "t3_thread_configure" });
    expect(
      configure.calls?.map((call) => [call.form?.kind, ids({ tool: "", calls: [call] })]),
    ).toEqual([
      ["read", ["fwai.threads.read"]],
      ["write", ["fwai.threads.configure"]],
    ]);
    expect(configure.calls?.[1]?.form?.fields).toContain("modelSelection");
    const formOf = (args: Record<string, unknown>) =>
      lookupTool(owner(), { name: "t3_thread_configure", arguments: args }).calls?.[0]?.form?.kind;
    expect(formOf({ runtimeMode: null })).toBe("read");
    expect(formOf({ gatewayProjectId: null })).toBe("write");
    // A runtime-only condition is named, so the permission can be found.
    expect(configure.calls?.[1]?.moreWith).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          when: expect.stringContaining("run mode"),
          permissions: [expect.objectContaining({ permission: "fwai.threads.escalate" })],
        }),
      ]),
    );
  });

  it("names the fields an object argument adds for, never a bare *", () => {
    const update = lookupTool(owner(), { name: "fwai_settings_update" }).calls?.[0];
    const security = update?.moreWith?.find((more) => more.argument === "settings");
    expect(security?.keys).toContain("defaultRuntimeMode");
    expect(update?.moreWith?.some((more) => more.argument === "*")).toBe(false);
    const reset = update?.moreWith?.find((more) => more.argument === "reset");
    expect(reset?.includes).toContain("defaultRuntimeMode");
    // An action alone still lists what its arguments add.
    expect(
      lookupTool(owner(), { name: "preview_act", action: "upload" }).calls?.[0]?.moreWith,
    ).toBeDefined();
    expect(
      lookupTool(owner(), { name: "preview_act", arguments: { action: "upload" } }).calls?.[0]
        ?.moreWith,
    ).toBeUndefined();
  });

  it("lists the top-level fields a rule on every field adds for", () => {
    const approve = lookupTool(owner(), {
      name: "pull_request_update",
      action: "approve-workflows",
    }).calls?.[0];
    const edit = approve?.moreWith?.find((more) =>
      more.permissions.some((entry) => entry.permission === "fwai.pulls.write"),
    );
    expect(edit?.keys).toContain("title");
    expect(edit?.argument).toBeUndefined();
  });

  it("judges a condition's permissions with that condition", () => {
    const settings = lookupTool(client(false, "full-access"), { name: "fwai_settings_update" })
      .calls?.[0]?.moreWith;
    const statuses = (settings ?? [])
      .flatMap((more) => more.permissions)
      .filter((entry) => entry.permission === "fwai.settings.security")
      .map((entry) => entry.status);
    expect(new Set(statuses).size).toBeLessThanOrEqual(1);
  });

  it("applies self-protection and argument facts as the gate does", () => {
    const own = lookupTool(owner(), {
      name: "fwai_provider_update",
      arguments: { action: "remove", instanceId: "codex" },
    }).calls?.[0];
    expect(own?.status).toBe("refused");
    expect(own?.reason).toContain("cut off the provider this run uses");
    expect(
      lookupTool(owner(), {
        name: "fwai_provider_update",
        arguments: { action: "remove", instanceId: "other" },
      }).calls?.[0]?.status,
    ).not.toBe("refused");
    expect(
      lookupTool(owner(), { name: "fwai_server_update", action: "update" }).calls?.[0]?.status,
    ).toBe("confirm");
    expect(
      ids(
        lookupTool(owner(), {
          name: "fwai_settings_update",
          arguments: { projectId: "p", reset: ["x"] },
        }),
      ),
    ).toContain("fwai.settings.security");
  });

  it("says a tool this server leaves out is not available", () => {
    const caller = { ...owner(), disabled: new Set(["run_on_local"]) } as CallerView;
    expect(lookupTool(caller, { name: "run_on_local" }).error).toBe(
      "This tool is not available here.",
    );
  });

  it("refuses the group's own tools outside a group chat run", () => {
    expect(lookupTool(owner(), { name: "fwai_chat_history" }).calls?.[0]?.status).toBe("refused");
  });

  it("tells the owner's AI how its modes run each call", () => {
    expect(lookupTool(owner("full-access"), { name: "t3_theme_set" }).calls?.[0]?.status).toBe(
      "runs",
    );
    expect(
      lookupTool(owner("approval-required"), { name: "t3_theme_set" }).calls?.[0]?.status,
    ).toBe("confirm");
    const plan = lookupTool(owner("full-access", { interactionMode: "plan" }), {
      name: "t3_theme_set",
    }).calls?.[0];
    expect(plan?.status).toBe("refused");
    expect(plan?.reason).toContain("plan mode");
    expect(
      lookupTool(owner("approval-required", { unattended: true }), { name: "t3_theme_set" })
        .calls?.[0]?.status,
    ).toBe("refused");
    expect(statuses(lookupTool(owner(), { name: "t3_theme_set" }))).toEqual({
      "fwai.environment.configure": undefined,
    });
  });

  it("tells a collaborator what its role holds", () => {
    const read = lookupTool(collaborator, { name: "t3_thread_read" });
    expect(statuses(read)).toEqual({ "fwai.threads.read": "held" });
    expect(read.calls?.[0]?.status).toBe("runs");
    const set = lookupTool(collaborator, { name: "t3_theme_set" });
    expect(statuses(set)).toEqual({ "fwai.environment.configure": "notHeld" });
    expect(set.calls?.[0]?.status).toBe("missing");
  });

  it("tells an MCP client without a thread what it may do and what needs a card", () => {
    expect(
      lookupTool(client(false, "full-access"), { name: "t3_theme_set" }).calls?.[0],
    ).toMatchObject({ status: "runs" });
    expect(
      lookupTool(client(false, "approval-required"), { name: "t3_theme_set" }).calls?.[0],
    ).toMatchObject({ status: "refused", reason: NO_CARD_TEXT });
    expect(
      lookupTool(client(true, "full-access"), { name: "t3_theme_set" }).calls?.[0]?.status,
    ).toBe("refused");
    expect(
      lookupTool(client(true, "full-access"), { name: "t3_theme_read" }).calls?.[0]?.status,
    ).toBe("runs");
  });

  it("tells an MCP client without a thread what it can never do from there", () => {
    const list = lookupTool(client(false, "full-access"), { name: "secret_list" });
    expect(list.calls?.[0]?.status).toBe("refused");
    expect(list.calls?.[0]?.reason).toContain("no thread");
    expect(statuses(list)).toEqual({ "fwai.secrets.list": "notHeld" });
    const chat = lookupTool(client(false, "full-access"), { name: "fwai_chat_read" });
    expect(chat.calls?.[0]?.reason).toContain("client whose message started the run");
    const write = lookupTool(client(true, "full-access"), { name: "t3_theme_set" });
    expect(statuses(write)).toEqual({ "fwai.environment.configure": "notHeld" });
    expect(statuses(lookupTool(client(true, "full-access"), { name: "t3_theme_read" }))).toEqual({
      "fwai.environment.read": "held",
    });
    expect(
      lookupTool(client(false, "full-access"), { name: "fwai_chat_mention" }).calls?.[0],
    ).toMatchObject({ status: "refused" });
  });
});
