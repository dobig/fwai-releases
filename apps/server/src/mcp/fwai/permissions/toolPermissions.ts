// fwai: every MCP tool's permissions (the permissions design §3, §3a, §3b): per tool, per action and per argument,
// the catalog's permissions a call needs, all of them. Internal tool names, as the gates see them.
// Nothing enforces these yet; today's gate lists (`legacy`) come from here. 🔑 / ⏻ are catalog
// flags: combine them with the call's `access` and action (`FwaiPermissionSpec`).
import { FWAI_THREAD_CONFIGURE_FIELD_NAMES, type FwaiPermissionId } from "@t3tools/contracts";
import { FWAI_RUN_ON_LOCAL_TOOL } from "@t3tools/shared/fwaiMcpNames";

import { given } from "../argumentValues.ts";

/** Every permission it names, all needed. */
export type Requirement = ReadonlyArray<FwaiPermissionId>;

/** The `McpToolAccess` declaration the call uses today, which the permissions design §7d keys off. */
export type McpToolAccessClass =
  | "reads"
  | "readsHistory"
  | "readsAsCaller"
  | "actsAsCaller"
  | "writes"
  | "writesOwnerWork"
  | "writesWithCapability"
  | "writesThreads"
  | "startsThreads"
  | "writesEnvironment";

/**
 * Where the call runs (the permissions design §3a, "端"): `S` the environment server, `S/L` the
 * server and, in a cloud environment, the user's own computer, `OC` the client that started the
 * turn, `H` the desktop host's channel.
 */
export type ExecutionSide = "S" | "S/L" | "OC" | "H";

/** What one action, branch or override adds; `access` and `side` replace the tool's. */
export interface ToolActionRule {
  readonly requires: Requirement;
  readonly access: McpToolAccessClass;
  readonly side?: ExecutionSide;
}

/**
 * More permissions when an argument is given: any value, one value, any of an object's keys, or a
 * key anywhere inside it. `access` and `side` replace the call's when it matches.
 */
export interface ToolArgumentRule {
  /** `*`: the arguments as a whole. */
  readonly argument: string;
  /** Matches only this value. */
  readonly equals?: string | boolean;
  /** For an object argument: matches when any of these keys is set. */
  readonly keys?: ReadonlyArray<string>;
  /** For an array argument: matches when it lists any of these. */
  readonly includes?: ReadonlyArray<string>;
  /** Matches when this key is set at any depth. */
  readonly nestedKey?: string;
  /** Only under these actions. */
  readonly actions?: ReadonlyArray<string>;
  readonly requires: Requirement;
  readonly access?: McpToolAccessClass;
  readonly side?: ExecutionSide;
}

/**
 * An enum argument whose every value needs its own permissions, as an action does. A value the
 * table does not list is not covered.
 */
export interface ToolBranchRule {
  readonly argument: string;
  /** The value an omitted argument means. */
  readonly absent: string;
  readonly values: Readonly<Record<string, Omit<ToolActionRule, "access">>>;
}

/** A fact only the handler knows when it runs, such as the gateway being connected. */
export type ToolCondition =
  | "gateway.notConnected"
  | "settings.resetWidensProject"
  | "thread.runtimeModeWidens"
  /** A ⏻ call on what the caller's own run depends on (`selfProtection.ts`): its card in every mode. */
  | "call.cutsOffCaller";

export interface ToolConditionRule {
  readonly when: ToolCondition;
  readonly actions?: ReadonlyArray<string>;
  readonly requires: Requirement;
  readonly side?: ExecutionSide;
}

/**
 * How today's gates treat the tool (group chat runs and other accounts' runs), until permissions replace them:
 * `groupChat` `listed` runs unasked in a group chat run, `listedFullAccess` unasked only under
 * full access, `inThreadFullAccess` unasked when the bot has full access; absent, the owner is
 * asked. `collaborator: "refused"`: another account's run may not call it.
 */
export interface LegacyGates {
  readonly groupChat?: "listed" | "listedFullAccess" | "inThreadFullAccess";
  readonly collaborator?: "refused";
}

export interface ToolPermissionRule {
  /** Needed whatever the action. */
  readonly requires: Requirement;
  /** The tool's declaration when its actions do not each have one. */
  readonly access?: McpToolAccessClass;
  readonly side: ExecutionSide;
  /** Needed on top of `requires`, per action. */
  readonly actions?: Readonly<Record<string, ToolActionRule>>;
  /** The action a call without one gets. */
  readonly defaultAction?: string;
  /** What a call without an action needs, for a tool whose action is optional and has no default. */
  readonly noAction?: ToolActionRule;
  /**
   * Given none of these arguments the call only reads: it needs this instead of `requires`. A
   * `null` counts as not given, except for `nullIsValue`'s, where it clears the setting.
   */
  readonly readsWithout?: {
    readonly arguments: ReadonlyArray<string>;
    readonly nullIsValue?: ReadonlyArray<string>;
  } & ToolActionRule;
  readonly branch?: ToolBranchRule;
  readonly arguments?: ReadonlyArray<ToolArgumentRule>;
  readonly conditions?: ReadonlyArray<ToolConditionRule>;
  /** Runs another tool by name: that tool's permissions apply too. */
  readonly forwards?: true;
  /** Kept out of the IAM (the permissions design §3): off in fwai, or no other principal is ever offered it. */
  readonly outsideIam?: true;
  readonly legacy?: LegacyGates;
}

type RuleOptions = Omit<ToolPermissionRule, "requires" | "access" | "side"> & {
  readonly side?: ExecutionSide;
};

const tool = (
  requires: Requirement,
  access: McpToolAccessClass,
  { side = "S", ...more }: RuleOptions = {},
): ToolPermissionRule => ({ requires, access, side, ...more });

const byAction = (
  actions: Readonly<Record<string, ToolActionRule>>,
  {
    side = "S",
    requires = [],
    ...more
  }: Omit<RuleOptions, "actions"> & {
    readonly requires?: Requirement;
    readonly access?: McpToolAccessClass;
  } = {},
): ToolPermissionRule => ({ requires, side, ...more, actions });

const act = (
  requires: Requirement,
  access: McpToolAccessClass,
  side?: ExecutionSide,
): ToolActionRule => ({ requires, access, ...(side === undefined ? {} : { side }) });

const LISTED = { groupChat: "listed" } as const;
const LISTED_FULL_ACCESS = { groupChat: "listedFullAccess" } as const;
const IN_THREAD_FULL_ACCESS = { groupChat: "inThreadFullAccess" } as const;
const REFUSED = { collaborator: "refused" } as const;

/** `fwai_settings_update` fields that decide what agents may do (the permissions design §3a). */
export const SECURITY_SETTING_KEYS: ReadonlyArray<string> = [
  "defaultRuntimeMode",
  "enableAgentBrowserAccess",
  "enableAgentDeviceAccess",
  "projectAgentBrowserAccessOverrides",
  "requireConnectDeviceApproval",
  "enablePreviewTunnel",
  "guestSharingEnabled",
  "enableDeviceSupport",
  "simlockDeviceHostsEnabled",
  "mcpGatewayEnabled",
  "disabledAgentMcpServers",
  "setAgentMcpServerOff",
  "disabledSkills",
  "fwaiLocalExecEnabled",
  "fwaiPluginsEnabled",
  "workflowsEnabled",
  "autoUpdateProviders",
  "observability",
];

/** A `secretRef` anywhere in the arguments (the permissions design §3 L). */
const SECRET_REF: ToolArgumentRule = {
  argument: "*",
  nestedKey: "secretRef",
  requires: ["fwai.secrets.use"],
};

/** Project scripts run on the host (the permissions design §3a, `fwai.settings.scripts`). */
const PROJECT_SCRIPTS: ToolArgumentRule = {
  argument: "scripts",
  requires: ["fwai.settings.scripts"],
};

/** `pull_request_update` fields that edit the pull request itself. */
const PULL_REQUEST_EDIT_FIELDS: ReadonlyArray<string> = [
  "title",
  "body",
  "ready",
  "state",
  "addLabels",
  "removeLabels",
  "requestReviewers",
];

const PREVIEW_USE: Requirement = ["fwai.browser.use"];
const PREVIEW_VIEW: Requirement = ["fwai.browser.view"];

export const TOOL_PERMISSIONS: Readonly<Record<string, ToolPermissionRule>> = {
  // A: basics
  tool_search: tool(["fwai.tools.discover"], "readsAsCaller", { legacy: LISTED }),
  tool_call: tool(["fwai.tools.discover"], "readsAsCaller", { forwards: true, legacy: LISTED }),
  orchestrator_capabilities: tool(["fwai.tools.discover"], "reads", { legacy: LISTED }),
  send_to_user: tool(["fwai.output.reply"], "actsAsCaller", { legacy: LISTED }),
  t3_submit_output: tool(["fwai.output.reply"], "actsAsCaller", { legacy: LISTED }),

  // B: output
  html_preview: tool(["fwai.output.render"], "readsAsCaller", { legacy: IN_THREAD_FULL_ACCESS }),
  html_render: tool(["fwai.output.render"], "actsAsCaller", { legacy: IN_THREAD_FULL_ACCESS }),
  t3_attachment_prepare_upload: tool(["fwai.attachments.send"], "writes", {
    legacy: IN_THREAD_FULL_ACCESS,
  }),
  t3_attachment_discard: tool(["fwai.attachments.send"], "writes", {
    legacy: IN_THREAD_FULL_ACCESS,
  }),
  t3_thread_send_attachments: tool(["fwai.attachments.send"], "writesThreads"),

  // D: subagents and workflows
  delegate_task: tool(["fwai.tasks.create"], "actsAsCaller", { legacy: LISTED }),
  task_status: tool(["fwai.tasks.get"], "actsAsCaller", { legacy: LISTED }),
  t3_background_wait: tool(["fwai.tasks.get"], "readsAsCaller", { legacy: LISTED }),
  task_cancel: tool(["fwai.tasks.cancel"], "actsAsCaller", { legacy: LISTED }),
  t3_workflow: byAction(
    {
      list: act([], "reads"),
      read: act([], "reads"),
      questions: act([], "reads"),
      store: act([], "reads"),
      hooks: act([], "writesOwnerWork"),
      start: act([], "writesOwnerWork"),
      signal: act([], "writesOwnerWork"),
      resume: act([], "writesOwnerWork"),
      cancel: act([], "writesOwnerWork"),
      withdraw: act([], "writesOwnerWork"),
      store_set: act([], "writesOwnerWork"),
      store_delete: act([], "writesOwnerWork"),
    },
    { requires: ["fwai.workflows.run"] },
  ),
  t3_workflow_stop: tool(["fwai.workflows.run"], "writesThreads"),

  // E: threads
  t3_thread_read: tool(["fwai.threads.read"], "readsHistory"),
  t3_thread_list: tool(["fwai.threads.read"], "readsHistory", {
    arguments: [
      {
        argument: "sharedWithMe",
        equals: true,
        requires: ["account.sharing"],
        access: "reads",
        side: "OC",
      },
    ],
  }),
  t3_thread_search: tool(["fwai.threads.read"], "readsHistory"),
  t3_thread_wait: tool(["fwai.threads.read"], "reads"),
  t3_thread_send: tool(["fwai.threads.message"], "writesThreads"),
  t3_queue: byAction({
    list: act(["fwai.threads.read"], "reads"),
    read: act(["fwai.threads.read"], "reads"),
    edit: act(["fwai.threads.message"], "writesThreads"),
    cancel: act(["fwai.threads.message"], "writesThreads"),
    reorder: act(["fwai.threads.message"], "writesThreads"),
    promote_to_steer: act(["fwai.threads.message"], "writesThreads"),
    resume: act(["fwai.threads.message"], "writesThreads"),
    start_now: act(["fwai.threads.message"], "writesThreads"),
    retry_prepare: act(["fwai.threads.message"], "writesThreads"),
    cancel_setup: act(["fwai.threads.message"], "writesThreads"),
  }),
  t3_pending_request: byAction({
    list: act(["fwai.threads.read"], "reads"),
    read: act(["fwai.threads.read"], "reads"),
    respond: act(["fwai.threads.answer"], "writesThreads"),
    approve: act(["fwai.threads.approve"], "writesThreads"),
    deny: act(["fwai.threads.answer"], "writesThreads"),
    dismiss: act(["fwai.threads.answer"], "writesThreads"),
  }),
  t3_thread_interrupt: tool(["fwai.threads.stop"], "writesThreads"),
  t3_thread_force_stop: tool(["fwai.threads.stop"], "writesThreads"),
  t3_thread_update: byAction({
    rename: act(["fwai.threads.update"], "writesThreads"),
    regenerate_title: act(["fwai.threads.update"], "writesThreads"),
  }),
  t3_thread_organize: byAction(
    {
      status: act(["fwai.threads.read"], "reads"),
      pin: act(["fwai.threads.update"], "writesThreads"),
      unpin: act(["fwai.threads.update"], "writesThreads"),
      snooze: act(["fwai.threads.update"], "writesThreads"),
      unsnooze: act(["fwai.threads.update"], "writesThreads"),
      settle: act(["fwai.threads.update"], "writesThreads"),
      unsettle: act(["fwai.threads.update"], "writesThreads"),
      archive: act(["fwai.threads.update"], "writesThreads"),
      unarchive: act(["fwai.threads.update"], "writesThreads"),
      mark_unread: act(["fwai.threads.update"], "writesThreads"),
      mark_read: act(["fwai.threads.update"], "writesThreads"),
      tag: act(["fwai.threads.update"], "writesThreads"),
      untag: act(["fwai.threads.update"], "writesThreads"),
      enable_auto_settle: act(["fwai.threads.update"], "writesThreads"),
      disable_auto_settle: act(["fwai.threads.update"], "writesThreads"),
      reorder: act(["fwai.threads.update"], "writesThreads"),
      move_workspace: act(["fwai.threads.update"], "writesThreads"),
      stop_session: act(["fwai.threads.update"], "writesThreads"),
      delete: act(["fwai.threads.delete"], "writesThreads"),
    },
    { legacy: REFUSED },
  ),
  t3_thread_transfer: byAction({
    status: act(["fwai.threads.read"], "reads"),
    fork: act(["fwai.threads.create"], "writesThreads"),
    merge_back: act(["fwai.threads.update"], "writesThreads"),
  }),
  fwai_thread_rollback: byAction(
    {
      list: act(["fwai.threads.read"], "reads"),
      rollback: act(["fwai.threads.rollback"], "writesThreads"),
    },
    { legacy: REFUSED },
  ),
  t3_thread_configure: tool(["fwai.threads.configure"], "writesThreads", {
    readsWithout: {
      arguments: ["modelSelection", ...FWAI_THREAD_CONFIGURE_FIELD_NAMES],
      nullIsValue: ["gatewayProjectId", "limitRecovery"],
      requires: ["fwai.threads.read"],
      access: "reads",
    },
    arguments: [{ argument: "toolSwitches", requires: ["fwai.settings.security"] }],
    // Lowering the run mode needs only `fwai.threads.configure`.
    conditions: [{ when: "thread.runtimeModeWidens", requires: ["fwai.threads.escalate"] }],
  }),
  t3_thread_launch: tool(["fwai.threads.create"], "startsThreads", { legacy: REFUSED }),
  create_threads: tool(["fwai.threads.create"], "actsAsCaller", { legacy: REFUSED }),
  fwai_thread_shares: byAction(
    {
      list: act(["fwai.threads.read"], "reads"),
      share: act(["fwai.threads.share"], "writesEnvironment"),
      revoke: act(["fwai.threads.share"], "writesThreads"),
      approve: act(["fwai.shares.approve"], "writesEnvironment"),
      reject: act(["fwai.threads.share"], "writesThreads"),
      close_guest_link: act(["fwai.threads.share"], "writesThreads"),
      dismiss_guest_message: act(["fwai.threads.share"], "writesThreads"),
      create_invite_link: act(["fwai.pairing.create"], "writesEnvironment"),
      create_guest_link: act(["fwai.pairing.create"], "writesEnvironment"),
      org_requests: act(["account.sharing"], "reads", "OC"),
      preview_invite: act(["account.sharing"], "reads", "OC"),
      approve_org_request: act(["account.sharing"], "writesEnvironment", "OC"),
      reject_org_request: act(["account.sharing"], "writesEnvironment", "OC"),
      accept_invite: act(["account.sharing"], "writesEnvironment", "OC"),
    },
    { defaultAction: "list", legacy: REFUSED },
  ),
  fwai_thread_copy: byAction(
    {
      targets: act(["fwai.threads.export"], "reads"),
      copy: act(["fwai.threads.export"], "writesEnvironment"),
    },
    {
      side: "OC",
      arguments: [{ argument: "withCode", equals: true, requires: ["fwai.workspace.export"] }],
      legacy: REFUSED,
    },
  ),

  // F: linked threads
  fwai_link_peers: tool(["fwai.links.read"], "readsAsCaller"),
  fwai_link_activity: tool(["fwai.links.read"], "readsAsCaller"),
  fwai_link_assign: tool(["fwai.links.assign"], "actsAsCaller"),

  // G: projects and worktrees
  t3_project_list: tool(["fwai.projects.read"], "reads"),
  t3_project_read: tool(["fwai.projects.read"], "reads"),
  t3_project_create: tool(["fwai.projects.write"], "writesEnvironment", {
    arguments: [PROJECT_SCRIPTS],
  }),
  t3_project_update: tool(["fwai.projects.write"], "writesEnvironment", {
    arguments: [PROJECT_SCRIPTS],
  }),
  t3_project_clone: byAction(
    {
      clone: act(["fwai.projects.write"], "writesEnvironment"),
      status: act(["fwai.projects.write"], "writesEnvironment"),
      cancel: act(["fwai.projects.write"], "writesEnvironment"),
      retry: act(["fwai.projects.write"], "writesEnvironment"),
    },
    { defaultAction: "clone" },
  ),
  t3_project_delete: tool(["fwai.projects.delete"], "writesEnvironment"),
  fwai_project_from_thread: tool(["fwai.projects.write"], "writesEnvironment", {
    legacy: REFUSED,
  }),
  fwai_project_layout_commands: byAction(
    {
      read: act(["fwai.projects.read"], "reads"),
      approve: act(["fwai.projects.layoutCommands"], "writesEnvironment"),
      revoke: act(["fwai.projects.write"], "writesEnvironment"),
    },
    { defaultAction: "read", legacy: REFUSED },
  ),
  fwai_project_publish: tool(["fwai.projects.publish"], "writesEnvironment", { legacy: REFUSED }),
  t3_worktree_list: tool(["fwai.worktrees.read"], "reads", { legacy: LISTED }),
  t3_worktree_status: byAction(
    {
      status: act(["fwai.worktrees.read"], "readsAsCaller"),
      add_repository: act(["fwai.worktrees.write"], "actsAsCaller"),
    },
    { defaultAction: "status", legacy: LISTED },
  ),
  t3_worktree_handoff: tool(["fwai.worktrees.handoff"], "actsAsCaller", { legacy: LISTED }),

  // H: the browser
  t3_preview_list: tool(["fwai.browser.list"], "readsAsCaller"),
  preview_status: tool(PREVIEW_VIEW, "readsAsCaller", { legacy: LISTED_FULL_ACCESS }),
  preview_snapshot: tool(PREVIEW_VIEW, "readsAsCaller", { legacy: LISTED_FULL_ACCESS }),
  preview_open: tool(PREVIEW_USE, "actsAsCaller", { legacy: LISTED_FULL_ACCESS }),
  preview_navigate: tool(PREVIEW_USE, "actsAsCaller", { legacy: LISTED_FULL_ACCESS }),
  preview_act: byAction(
    {
      click: act(PREVIEW_USE, "actsAsCaller"),
      type: act(PREVIEW_USE, "actsAsCaller"),
      hover: act(PREVIEW_USE, "actsAsCaller"),
      select: act(PREVIEW_USE, "actsAsCaller"),
      drag: act(PREVIEW_USE, "actsAsCaller"),
      upload: act([...PREVIEW_USE, "fwai.browser.upload"], "actsAsCaller"),
      press: act(PREVIEW_USE, "actsAsCaller"),
      scroll: act(PREVIEW_USE, "actsAsCaller"),
    },
    { arguments: [SECRET_REF], legacy: LISTED_FULL_ACCESS },
  ),
  preview_wait_for: tool(PREVIEW_USE, "readsAsCaller", { legacy: LISTED_FULL_ACCESS }),
  preview_resize: tool(PREVIEW_USE, "actsAsCaller", { legacy: LISTED_FULL_ACCESS }),
  preview_set_appearance: tool(PREVIEW_USE, "actsAsCaller", { legacy: LISTED_FULL_ACCESS }),
  preview_dialog: tool(PREVIEW_USE, "actsAsCaller", { legacy: LISTED_FULL_ACCESS }),
  preview_recording_start: tool(PREVIEW_USE, "actsAsCaller", { legacy: LISTED_FULL_ACCESS }),
  preview_recording_stop: tool(PREVIEW_USE, "actsAsCaller", { legacy: LISTED_FULL_ACCESS }),
  t3_preview_close: tool(PREVIEW_USE, "actsAsCaller", { legacy: LISTED_FULL_ACCESS }),
  preview_evaluate: tool(["fwai.browser.evaluate"], "actsAsCaller", {
    legacy: LISTED_FULL_ACCESS,
  }),

  // I: devices
  device_list: tool(["fwai.devices.view"], "readsAsCaller", { legacy: LISTED_FULL_ACCESS }),
  device_screenshot: tool(["fwai.devices.view"], "readsAsCaller", { legacy: LISTED_FULL_ACCESS }),
  device_open: tool(["fwai.devices.control"], "actsAsCaller", { legacy: LISTED_FULL_ACCESS }),
  device_close: tool(["fwai.devices.control"], "actsAsCaller", { legacy: LISTED_FULL_ACCESS }),

  // J: the forge
  pull_request_list: tool(["fwai.pulls.read"], "reads", { legacy: LISTED }),
  pull_request_read: tool(["fwai.pulls.read"], "reads", { legacy: LISTED }),
  read_pull_request_guide: tool(["fwai.pulls.read"], "reads", { legacy: LISTED }),
  list_thread_pull_requests: tool(["fwai.pulls.read"], "reads", { legacy: LISTED }),
  ci_logs: tool(["fwai.pulls.read"], "reads", { legacy: LISTED }),
  pull_request_create: tool(["fwai.pulls.write"], "writesWithCapability", {
    legacy: LISTED_FULL_ACCESS,
  }),
  pull_request_update: byAction(
    {
      "delete-branch": act(["fwai.pulls.write"], "writesWithCapability"),
      "update-branch": act(["fwai.pulls.write"], "writesWithCapability"),
      "disable-auto-merge": act(["fwai.pulls.write"], "writesWithCapability"),
      revert: act(["fwai.pulls.write"], "writesWithCapability"),
      "approve-workflows": act(["fwai.pulls.approveWorkflows"], "writesWithCapability"),
    },
    {
      // Without an action it edits the pull request.
      noAction: act(["fwai.pulls.write"], "writesWithCapability"),
      // The edit fields apply before the action, so approving workflows cannot carry an edit.
      arguments: [
        {
          argument: "*",
          keys: PULL_REQUEST_EDIT_FIELDS,
          actions: ["approve-workflows"],
          requires: ["fwai.pulls.write"],
        },
      ],
      legacy: LISTED_FULL_ACCESS,
    },
  ),
  pull_request_respond: tool(["fwai.pulls.write"], "writesWithCapability", {
    legacy: LISTED_FULL_ACCESS,
  }),
  pull_request_review: tool(["fwai.pulls.review"], "writesWithCapability", {
    legacy: LISTED_FULL_ACCESS,
  }),
  pull_request_merge: tool(["fwai.pulls.merge"], "writesWithCapability", {
    legacy: IN_THREAD_FULL_ACCESS,
  }),
  watch_pull_request: tool(["fwai.pulls.watch"], "writesThreads", {
    legacy: IN_THREAD_FULL_ACCESS,
  }),
  unwatch_pull_request: tool(["fwai.pulls.watch"], "writesThreads", {
    legacy: IN_THREAD_FULL_ACCESS,
  }),
  link_pull_request: tool(["fwai.pulls.link"], "writesThreads", { legacy: IN_THREAD_FULL_ACCESS }),
  link_pull_requests: tool(["fwai.pulls.link"], "writesThreads", {
    legacy: IN_THREAD_FULL_ACCESS,
  }),
  unlink_pull_request: tool(["fwai.pulls.link"], "writesThreads", {
    legacy: IN_THREAD_FULL_ACCESS,
  }),
  unlink_pull_requests: tool(["fwai.pulls.link"], "writesThreads", {
    legacy: IN_THREAD_FULL_ACCESS,
  }),
  write_pull_request_guides: tool(["fwai.pulls.configure"], "writesWithCapability", {
    legacy: IN_THREAD_FULL_ACCESS,
  }),
  ci_rerun: tool(["fwai.ci.rerun"], "writesWithCapability", { legacy: LISTED_FULL_ACCESS }),
  read_issue: tool(["fwai.issues.read"], "reads", { legacy: LISTED }),
  list_issues: tool(["fwai.issues.read"], "reads", { legacy: LISTED }),
  list_thread_issues: tool(["fwai.issues.read"], "reads", { legacy: LISTED }),
  create_issue: tool(["fwai.issues.write"], "writesWithCapability", {
    legacy: LISTED_FULL_ACCESS,
  }),
  comment_on_issue: tool(["fwai.issues.write"], "writesWithCapability", {
    legacy: LISTED_FULL_ACCESS,
  }),
  set_issue_state: tool(["fwai.issues.write"], "writesWithCapability", {
    legacy: LISTED_FULL_ACCESS,
  }),
  fwai_issue_update: tool(["fwai.issues.write"], "writesWithCapability", { legacy: REFUSED }),
  link_issue: tool(["fwai.issues.link"], "writesThreads", { legacy: LISTED }),
  unlink_issue: tool(["fwai.issues.link"], "writesThreads", { legacy: LISTED }),

  // K: the environment's scheduled tasks (a group run's go to its group's, `chat.schedules.*`)
  list_scheduled_tasks: tool(["fwai.schedules.read"], "reads", { legacy: LISTED }),
  schedule_task: byAction(
    {
      save: act(["fwai.schedules.write"], "startsThreads"),
      webhook_deliveries: act(["fwai.schedules.webhook"], "reads"),
      rotate_webhook_token: act(["fwai.schedules.webhook"], "writes"),
    },
    {
      defaultAction: "save",
      arguments: [
        SECRET_REF,
        // A new task starts threads; changing one only writes it.
        { argument: "scheduledTaskId", actions: ["save"], requires: [], access: "writes" },
      ],
      legacy: LISTED,
    },
  ),
  delete_scheduled_task: tool(["fwai.schedules.write"], "writes", { legacy: LISTED }),
  run_scheduled_task_now: tool(["fwai.schedules.run"], "writesEnvironment"),

  // L: secrets
  secret_list: tool(["fwai.secrets.list"], "readsAsCaller"),
  request_secret: tool(["fwai.secrets.use"], "actsAsCaller"),

  // M: the environment's configuration
  t3_environment_read: tool(["fwai.environment.read"], "reads"),
  t3_mcp_servers_read: tool(["fwai.environment.read"], "reads"),
  t3_theme_read: tool(["fwai.environment.read"], "reads"),
  t3_environment_preferences_update: tool(["fwai.environment.configure"], "writesEnvironment"),
  t3_theme_set: tool(["fwai.environment.configure"], "writesEnvironment"),
  t3_mcp_server_update: tool(["fwai.mcpServers.configure"], "writesEnvironment", {
    arguments: [SECRET_REF],
  }),

  // N: as the owner's personal agent
  fwai_agent_request: tool(["fwai.agent.act"], "actsAsCaller", {
    arguments: [{ argument: "cancelRequestId", requires: ["account.personalAgent"], side: "OC" }],
    legacy: REFUSED,
  }),
  fwai_agent_colleagues: tool(["fwai.agent.act"], "readsAsCaller", { legacy: REFUSED }),
  fwai_agent_inbox: tool(["fwai.agent.act"], "readsAsCaller", { legacy: REFUSED }),
  fwai_agent_propose: tool(["fwai.agent.act"], "readsAsCaller", { legacy: REFUSED }),
  fwai_agent_work_start: tool(["fwai.agent.act"], "readsAsCaller", { legacy: REFUSED }),
  fwai_job: tool(["fwai.agent.act"], "actsAsCaller", { legacy: REFUSED }),
  fwai_job_read: tool(["fwai.agent.act"], "readsAsCaller", { legacy: REFUSED }),
  fwai_job_steps: tool(["fwai.agent.act"], "readsAsCaller", { legacy: REFUSED }),
  fwai_lookup_gate: tool(["fwai.agent.act"], "readsAsCaller", { legacy: REFUSED }),
  fwai_agent_thread_list: tool(["fwai.agent.act"], "readsAsCaller", { legacy: REFUSED }),
  fwai_agent_thread_read: tool(["fwai.agent.act"], "readsAsCaller", { legacy: REFUSED }),
  fwai_agent_prior_request_read: tool(["fwai.agent.act"], "readsAsCaller", { legacy: REFUSED }),

  // Group chat tools, offered only in a group chat run (the permissions design §2).
  fwai_chat_history: tool(["chat.messages.read"], "readsAsCaller", { legacy: LISTED }),
  fwai_chat_attachment: tool(["chat.messages.read"], "readsAsCaller", { legacy: LISTED }),
  fwai_chat_attach: tool(["chat.messages.attach"], "readsAsCaller", { legacy: LISTED }),
  fwai_chat_mention: tool(["chat.bots.invoke"], "readsAsCaller", { legacy: LISTED }),
  fwai_chat_group_read: tool(["chat.groups.read"], "readsAsCaller"),
  // Only the bot's own replies: what posting them needed.
  fwai_chat_resolve: tool(["chat.messages.send"], "readsAsCaller", { legacy: LISTED }),
  // Asks; never grants: the owner answers on the relay (the permissions design §7).
  fwai_permission_request: tool(["fwai.tools.discover"], "readsAsCaller"),
  // Every caller may look up what tools need: the group gate never hides or refuses it.
  fwai_tool_permissions: tool(["fwai.tools.discover"], "reads"),
  fwai_chat_add_bot: tool(["chat.bots.add"], "actsAsCaller"),

  fwai_settings_read: tool(["fwai.settings.read"], "reads", { legacy: REFUSED }),
  fwai_settings_update: tool(["fwai.settings.write"], "writesEnvironment", {
    arguments: [
      { argument: "settings", keys: SECURITY_SETTING_KEYS, requires: ["fwai.settings.security"] },
      {
        argument: "settings",
        keys: ["defaultProjectScripts"],
        requires: ["fwai.settings.scripts"],
      },
      // Dropping a project's override is a write of that field, as `settings` is.
      { argument: "reset", includes: SECURITY_SETTING_KEYS, requires: ["fwai.settings.security"] },
      {
        argument: "reset",
        includes: ["defaultProjectScripts"],
        requires: ["fwai.settings.scripts"],
      },
    ],
    conditions: [{ when: "settings.resetWidensProject", requires: ["fwai.settings.security"] }],
    legacy: REFUSED,
  }),
  fwai_keybindings: byAction(
    {
      list: act(["fwai.settings.read"], "reads"),
      set: act(["fwai.settings.write"], "writesEnvironment"),
      remove: act(["fwai.settings.write"], "writesEnvironment"),
      reset: act(["fwai.settings.write"], "writesEnvironment"),
    },
    { legacy: REFUSED },
  ),
  // `current` goes through the client that started the turn; `all` runs on the server.
  fwai_client_preferences_read: tool([], "reads", {
    branch: {
      argument: "target",
      absent: "current",
      values: {
        current: { requires: ["client.preferences"], side: "OC" },
        all: { requires: ["fwai.settings.read"] },
      },
    },
    legacy: REFUSED,
  }),
  fwai_client_preferences_update: tool([], "writesEnvironment", {
    branch: {
      argument: "target",
      absent: "current",
      values: {
        current: { requires: ["client.preferences"], side: "OC" },
        all: { requires: ["fwai.settings.write"] },
      },
    },
    legacy: REFUSED,
  }),
  fwai_privacy_consent: byAction(
    {
      read: act([], "reads"),
      set: act([], "writesEnvironment"),
    },
    {
      branch: {
        argument: "target",
        absent: "current",
        values: {
          current: { requires: ["client.privacy"], side: "OC" },
          all: { requires: ["fwai.privacy.all"] },
        },
      },
      legacy: REFUSED,
    },
  ),

  fwai_provider_list: byAction(
    {
      instances: act([], "reads"),
      registry: act([], "reads"),
      acp_providers: act([], "reads"),
    },
    { requires: ["fwai.providers.read"], defaultAction: "instances", legacy: REFUSED },
  ),
  fwai_provider_update: byAction(
    {
      create: act(["fwai.providers.configure"], "writesEnvironment"),
      update: act(["fwai.providers.configure"], "writesEnvironment"),
      remove: act(["fwai.providers.configure"], "writesEnvironment"),
      refresh: act(["fwai.providers.configure"], "writesEnvironment"),
      acp_set_provider: act(["fwai.providers.configure"], "writesEnvironment"),
      acp_disable_provider: act(["fwai.providers.configure"], "writesEnvironment"),
    },
    { arguments: [SECRET_REF], legacy: REFUSED },
  ),
  fwai_provider_install: byAction(
    {
      status: act(["fwai.providers.read"], "reads"),
      install: act(["fwai.providers.install"], "writesEnvironment"),
      upgrade: act(["fwai.providers.install"], "writesEnvironment"),
      uninstall: act(["fwai.providers.install"], "writesEnvironment"),
      cancel: act(["fwai.providers.install"], "writesEnvironment"),
    },
    { legacy: REFUSED },
  ),
  fwai_provider_auth: byAction(
    {
      status: act(["fwai.providers.read"], "reads"),
      gateway_status: act(["fwai.providers.read"], "reads"),
      sign_in: act(["account.providers.signIn"], "writesEnvironment", "OC"),
      respond: act(["fwai.providers.auth"], "writesEnvironment"),
      complete: act(["fwai.providers.auth"], "writesEnvironment"),
      cancel: act(["fwai.providers.auth"], "writesEnvironment"),
      sign_out: act(["fwai.providers.auth"], "writesEnvironment"),
      gateway_sign_in: act(["fwai.providers.auth"], "writesEnvironment"),
      gateway_sign_out: act(["fwai.providers.auth"], "writesEnvironment"),
    },
    { arguments: [SECRET_REF], legacy: REFUSED },
  ),
  fwai_provider_feedback: tool(["fwai.providers.feedback"], "writesThreads", { legacy: REFUSED }),

  // Credentials and the vault
  fwai_credentials: byAction(
    {
      read: act(["fwai.credentials.read"], "reads"),
      source_control_token: act(["fwai.credentials.write"], "writesEnvironment"),
      source_control_sign_in_start: act(["fwai.credentials.write"], "writesEnvironment"),
      source_control_sign_in_wait: act(["fwai.credentials.write"], "writesEnvironment"),
      source_control_sign_in_cancel: act(["fwai.credentials.write"], "writesEnvironment"),
      source_control_sign_out: act(["fwai.credentials.write"], "writesEnvironment"),
      source_control_account: act(["fwai.credentials.write"], "writesEnvironment"),
      source_control_setting: act(["fwai.credentials.write"], "writesEnvironment"),
      speech_key: act(["fwai.credentials.write"], "writesEnvironment"),
      text_generator: act(["fwai.credentials.write"], "writesEnvironment"),
      usage_limit_source: act(["fwai.credentials.write"], "writesEnvironment"),
      issue_tracker_connect: act(["fwai.credentials.write"], "writesEnvironment"),
      issue_tracker_bind: act(["fwai.credentials.write"], "writesEnvironment"),
    },
    { arguments: [SECRET_REF], legacy: REFUSED },
  ),
  fwai_vault: byAction(
    {
      list: act(["fwai.vault.read"], "reads"),
      sync_status: act(["fwai.vault.read"], "reads"),
      approvals: act(["fwai.vault.read"], "reads"),
      create: act(["fwai.vault.write"], "writesEnvironment"),
      update: act(["fwai.vault.write"], "writesEnvironment"),
      delete: act(["fwai.vault.write"], "writesEnvironment"),
      restore_previous: act(["fwai.vault.write"], "writesEnvironment"),
      sync_join: act(["fwai.vault.sync"], "writesEnvironment"),
      sync_leave: act(["fwai.vault.sync"], "writesEnvironment"),
      sync_turn_off: act(["fwai.vault.sync"], "writesEnvironment"),
      sync_rotate: act(["fwai.vault.sync"], "writesEnvironment"),
      sync_revoke: act(["fwai.vault.sync"], "writesEnvironment"),
      answer_approval: act(["fwai.vault.approve"], "writesEnvironment"),
    },
    { arguments: [SECRET_REF], legacy: REFUSED },
  ),

  // Remote access
  fwai_connect: byAction(
    {
      status: act(["fwai.connect.read"], "reads"),
      clients: act(["fwai.connect.read"], "reads"),
      set_preferences: act(["fwai.connect.manage"], "writesEnvironment"),
      revoke_client: act(["fwai.connect.manage"], "writesEnvironment"),
      revoke_device: act(["fwai.connect.manage"], "writesEnvironment"),
      revoke_pairing_link: act(["fwai.connect.manage"], "writesEnvironment"),
      create_pairing_link: act(["fwai.pairing.create"], "writesEnvironment"),
      enable: act(["account.connect"], "writesEnvironment", "OC"),
      disconnect: act(["account.connect"], "writesEnvironment", "OC"),
      approve_device: act(["account.connect"], "writesEnvironment"),
    },
    { legacy: REFUSED },
  ),
  fwai_desktop: byAction(
    {
      read: act(["fwai.desktop.read"], "reads"),
      network: act(["fwai.desktop.read"], "reads"),
      set_exposure: act(["fwai.desktop.network"], "writesEnvironment"),
      set_tailscale_serve: act(["fwai.desktop.network"], "writesEnvironment"),
      set_local_environment: act(["fwai.desktop.network"], "writesEnvironment"),
      set_wsl_backend: act(["fwai.desktop.network"], "writesEnvironment"),
      set_wsl_distro: act(["fwai.desktop.network"], "writesEnvironment"),
      set_wsl_only: act(["fwai.desktop.network"], "writesEnvironment"),
    },
    { side: "H", legacy: REFUSED },
  ),

  // Running on the user's computer, and folder sync
  [FWAI_RUN_ON_LOCAL_TOOL]: tool(["fwai.localExec.run"], "reads", { side: "S/L" }),
  fwai_local_device: byAction(
    {
      computers: act(["fwai.localExec.read"], "reads"),
      cards: act(["fwai.localExec.read"], "reads"),
      pending: act(["fwai.localExec.read"], "reads"),
      read_log: act(["fwai.localExec.read"], "reads"),
      approve: act(["fwai.localExec.approve"], "writesEnvironment"),
      deny: act(["fwai.localExec.approve"], "writesEnvironment"),
      abort: act(["fwai.localExec.approve"], "writesEnvironment"),
    },
    { legacy: REFUSED },
  ),
  fwai_local_device_settings: byAction(
    {
      status: act(["fwai.localExec.read"], "reads"),
      audit: act(["fwai.localExec.read"], "reads"),
      set_enabled: act(["fwai.localExec.configure"], "writesEnvironment"),
    },
    { legacy: REFUSED },
  ),
  fwai_sync_status: tool(["fwai.sync.read"], "reads", { side: "S/L", legacy: REFUSED }),
  fwai_sync_manage: byAction(
    {
      create: act(["fwai.sync.create"], "writesEnvironment"),
      remove: act(["fwai.sync.manage"], "writesEnvironment"),
      pause: act(["fwai.sync.manage"], "writesEnvironment"),
      resume: act(["fwai.sync.manage"], "writesEnvironment"),
      flush: act(["fwai.sync.manage"], "writesEnvironment"),
      set_upload_limit: act(["fwai.sync.manage"], "writesEnvironment"),
      restore_conflict_copy: act(["fwai.sync.manage"], "writesEnvironment"),
      confirm_deletions: act(["fwai.sync.deletions"], "writesEnvironment"),
      discard_deletions: act(["fwai.sync.deletions"], "writesEnvironment"),
      set_deletion_guard: act(["fwai.sync.deletions"], "writesEnvironment"),
    },
    { side: "S/L", legacy: REFUSED },
  ),
  fwai_sync_snapshots: byAction(
    {
      list: act(["fwai.sync.read"], "reads", "S/L"),
      file_versions: act(["fwai.sync.read"], "reads", "S/L"),
      create: act(["fwai.snapshots.restore"], "writesEnvironment"),
      restore: act(["fwai.snapshots.restore"], "writesEnvironment"),
    },
    { legacy: REFUSED },
  ),

  // Workflows, link groups and other CLIs' sessions
  fwai_workflow_definitions: byAction(
    {
      read: act(["fwai.projects.read"], "reads"),
      save: act(["fwai.workflows.define"], "writesOwnerWork"),
      delete: act(["fwai.workflows.define"], "writesOwnerWork"),
    },
    { legacy: REFUSED },
  ),
  fwai_link_group: byAction(
    {
      list: act(["fwai.linkGroups.read"], "reads"),
      chain: act(["fwai.linkGroups.read"], "reads"),
      create: act(["fwai.linkGroups.manage"], "writesEnvironment"),
      set_member: act(["fwai.linkGroups.manage"], "writesEnvironment"),
      remove_member: act(["fwai.linkGroups.manage"], "writesEnvironment"),
      pause: act(["fwai.linkGroups.manage"], "writesEnvironment"),
      resume: act(["fwai.linkGroups.manage"], "writesEnvironment"),
      end: act(["fwai.linkGroups.manage"], "writesEnvironment"),
      stop_task: act(["fwai.linkGroups.manage"], "writesEnvironment"),
    },
    { legacy: REFUSED },
  ),
  fwai_agent_sessions: byAction(
    {
      scan: act(["fwai.agentSessions.read"], "reads"),
      import: act(["fwai.agentSessions.import"], "writesEnvironment"),
    },
    { legacy: REFUSED },
  ),

  // Ops
  fwai_notifications: byAction(
    {
      list: act(["fwai.ops.read"], "reads"),
      mark_read: act(["fwai.ops.manage"], "writesEnvironment"),
      clear: act(["fwai.ops.manage"], "writesEnvironment"),
      // Its only items are a sync's held deletions (`FwaiNotificationAction`).
      act: act(["fwai.sync.deletions"], "writesEnvironment", "S/L"),
    },
    { legacy: REFUSED },
  ),
  fwai_storage: byAction(
    {
      status: act(["fwai.ops.read"], "reads"),
      cleanup: act(["fwai.ops.manage"], "writesEnvironment"),
      reclaim_database: act(["fwai.server.restart"], "writesEnvironment"),
    },
    { legacy: REFUSED },
  ),
  fwai_diagnostics: byAction(
    {
      processes: act(["fwai.ops.read"], "reads"),
      resources: act(["fwai.ops.read"], "reads"),
      traces: act(["fwai.ops.read"], "reads"),
      retry_telemetry: act(["fwai.ops.manage"], "writesEnvironment"),
      signal: act(["fwai.processes.signal"], "writesEnvironment"),
    },
    { legacy: REFUSED },
  ),
  fwai_speech_models: byAction(
    {
      status: act(["fwai.ops.read"], "reads"),
      list: act(["fwai.ops.read"], "reads"),
      download: act(["fwai.ops.manage"], "writesEnvironment"),
      cancel: act(["fwai.ops.manage"], "writesEnvironment"),
      remove: act(["fwai.ops.manage"], "writesEnvironment"),
      link: act(["fwai.ops.manage"], "writesEnvironment"),
      prepare: act(["fwai.ops.manage"], "writesEnvironment"),
      unload: act(["fwai.ops.manage"], "writesEnvironment"),
    },
    { legacy: REFUSED },
  ),
  fwai_device_hosts: byAction(
    {
      list: act(["fwai.ops.read"], "reads"),
      save: act(["fwai.deviceHosts.configure"], "writesEnvironment"),
      remove: act(["fwai.deviceHosts.configure"], "writesEnvironment"),
      test: act(["fwai.deviceHosts.configure"], "writesEnvironment"),
      configure: act(["fwai.deviceHosts.configure", "fwai.settings.security"], "writesEnvironment"),
    },
    { legacy: REFUSED },
  ),
  fwai_server_update: byAction(
    {
      check: act(["fwai.ops.read"], "reads"),
      update: act(["fwai.server.restart"], "writesEnvironment"),
    },
    { legacy: REFUSED },
  ),
  fwai_usage: byAction(
    {
      summary: act(["fwai.ops.read"], "reads"),
      limits: act(["fwai.ops.read"], "reads"),
      refresh_rates: act(["fwai.ops.manage"], "writesEnvironment"),
      consume_reset_credit: act(["fwai.usage.spend"], "writesEnvironment"),
    },
    { legacy: REFUSED },
  ),
  fwai_gateway: byAction(
    {
      status: act(["fwai.gateway.configure"], "reads"),
      quota: act(["account.gateway"], "reads", "OC"),
      colleagues: act(["account.gateway"], "reads", "OC"),
      connect: act(["fwai.gateway.configure"], "writesEnvironment"),
      set_routing: act(["fwai.gateway.configure"], "writesEnvironment"),
      set_project: act(["fwai.gateway.configure"], "writesEnvironment"),
      disconnect: act(["fwai.gateway.configure"], "writesEnvironment"),
    },
    {
      // Not yet connected, it approves the gateway's sign-in as the account.
      conditions: [
        {
          when: "gateway.notConnected",
          actions: ["connect"],
          requires: ["account.gateway"],
          side: "OC",
        },
      ],
      legacy: REFUSED,
    },
  ),

  // The personal agent and group AIs, managed from the owner's thread
  fwai_personal_agent: byAction(
    {
      read: act(["fwai.personalAgent.read"], "reads"),
      set_enabled: act(["fwai.personalAgent.configure"], "writesEnvironment"),
      configure: act(["fwai.personalAgent.configure"], "writesEnvironment"),
      set_permissions: act(["fwai.personalAgent.configure"], "writesEnvironment"),
      requests: act(["account.personalAgent"], "reads", "OC"),
      decide_request: act(["account.personalAgent"], "writesEnvironment", "OC"),
      block: act(["account.personalAgent"], "writesEnvironment", "OC"),
      unblock: act(["account.personalAgent"], "writesEnvironment", "OC"),
    },
    { legacy: REFUSED },
  ),
  fwai_group_ai: byAction(
    {
      // Every group's bots and deliveries in this environment, not one group's.
      list: act(["fwai.groupAi.read"], "reads"),
      open_delivery: act(["fwai.groupAi.read"], "reads"),
      bind: act(["chat.bots.add"], "writesEnvironment"),
      unbind: act(["chat.bots.remove"], "writesEnvironment"),
      approve: act(["chat.bots.approve"], "writesEnvironment"),
      approve_for_run: act(["chat.bots.approve"], "writesEnvironment"),
      deny: act(["chat.bots.approve"], "writesEnvironment"),
      update: act(["account.bots.manage"], "writesEnvironment", "OC"),
      pause: act(["account.bots.manage"], "writesEnvironment", "OC"),
      resume: act(["account.bots.manage"], "writesEnvironment", "OC"),
      cancel_delivery: act(["account.bots.manage"], "writesEnvironment", "OC"),
      retry_delivery: act(["account.bots.manage"], "writesEnvironment", "OC"),
      stop_chain: act(["account.bots.manage"], "writesEnvironment", "OC"),
    },
    { legacy: REFUSED },
  ),
  fwai_group_schedules: byAction(
    {
      list: act(["account.schedules"], "reads", "OC"),
      set_enabled: act(["account.schedules"], "writesEnvironment", "OC"),
      confirm: act(["account.schedules"], "writesEnvironment", "OC"),
      delete: act(["account.schedules"], "writesEnvironment", "OC"),
      edit: act(["chat.schedules.create"], "writesEnvironment"),
    },
    { arguments: [SECRET_REF], legacy: REFUSED },
  ),

  // Plugins: their contracts, their data, and the agent's own plugins
  fwai_plugins: byAction(
    {
      guide: act(["fwai.plugins.read"], "reads"),
      list: act(["fwai.plugins.read"], "reads"),
      get: act(["fwai.plugins.read"], "reads"),
      kv_list: act(["fwai.plugins.data.read"], "reads"),
      kv_get: act(["fwai.plugins.data.read"], "reads"),
      kv_set: act(["fwai.plugins.data.write"], "writes"),
      kv_delete: act(["fwai.plugins.data.write"], "writes"),
      create_or_update: act(["fwai.plugins.manage"], "writesEnvironment"),
      set_enabled: act(["fwai.plugins.manage"], "writesEnvironment"),
      remove: act(["fwai.plugins.manage"], "writesEnvironment"),
    },
    { legacy: REFUSED },
  ),
  // Plugins' own tools, approved by the owner for use without asking
  fwai_plugin_query: tool(["fwai.plugins.tools.query"], "reads", { legacy: REFUSED }),
  fwai_plugin_call: tool(["fwai.plugins.tools.call"], "writes", { legacy: REFUSED }),

  // The owner's account, through the client that started the turn
  fwai_chat_read: byAction(
    {
      conversations: act(["account.chat.read"], "reads"),
      conversation: act(["account.chat.read"], "reads"),
      messages: act(["account.chat.read"], "reads"),
      search: act(["account.chat.read"], "reads"),
      contacts: act(["account.chat.read"], "reads"),
      pending: act(["account.chat.read"], "reads"),
    },
    { side: "OC", legacy: REFUSED },
  ),
  fwai_chat_send: byAction(
    {
      open_dm: act(["account.chat.send"], "writes"),
      send: act(["account.chat.send"], "writes"),
      edit: act(["account.chat.send"], "writes"),
      recall: act(["account.chat.send"], "writes"),
      mark_read: act(["account.chat.send"], "writes"),
      mute: act(["account.chat.send"], "writes"),
      unmute: act(["account.chat.send"], "writes"),
      hide: act(["account.chat.send"], "writes"),
      unhide: act(["account.chat.send"], "writes"),
      clear: act(["account.chat.clear"], "writes"),
    },
    { side: "OC", legacy: REFUSED },
  ),
  fwai_chat_group: tool(["account.chat.social"], "writes", {
    actions: Object.fromEntries(
      [
        "create",
        "rename",
        "invite",
        "uninvite",
        "link",
        "links",
        "revoke_link",
        "join",
        "accept",
        "decline",
        "role",
        "remove",
        "leave",
        "transfer",
        "dissolve",
      ].map((action) => [action, act([], action === "links" ? "reads" : "writes")]),
    ),
    side: "OC",
    legacy: REFUSED,
  }),
  fwai_chat_contacts: tool(["account.chat.social"], "writes", {
    actions: Object.fromEntries(
      [
        "add",
        "accept",
        "ignore",
        "block_request",
        "withdraw",
        "link",
        "accept_link",
        "delete",
        "block",
        "unblock",
      ].map((action) => [action, act([], "writes")]),
    ),
    side: "OC",
    legacy: REFUSED,
  }),
  fwai_chat_preferences: byAction(
    {
      read: act(["account.chat.read"], "reads"),
      update: act(["account.chat.clear"], "writes"),
      clear_local_history: act(["account.chat.clear"], "writes"),
    },
    { side: "OC", legacy: REFUSED },
  ),
  fwai_account_environments: byAction(
    {
      list: act(["account.environments"], "reads"),
      link: act(["account.environments"], "writesEnvironment"),
      unlink: act(["account.environments"], "writesEnvironment"),
    },
    { side: "OC", legacy: REFUSED },
  ),
  fwai_cloud_environment: byAction(
    {
      status: act(["account.cloud"], "reads"),
      turn_on: act(["account.cloud"], "writesEnvironment"),
      turn_off: act(["account.cloud"], "writesEnvironment"),
      retry: act(["account.cloud"], "writesEnvironment"),
    },
    { side: "OC", legacy: REFUSED },
  ),

  // The client that started the turn
  fwai_current_client: tool(["client.info"], "reads", { side: "OC", legacy: REFUSED }),
  fwai_desktop_app: byAction(
    {
      status: act(["client.desktopApp"], "reads"),
      update_check: act(["client.desktopApp"], "writesEnvironment"),
      update_download: act(["client.desktopApp"], "writesEnvironment"),
      update_install: act(["client.desktopApp"], "writesEnvironment"),
      set_update_channel: act(["client.desktopApp"], "writesEnvironment"),
      cli_install: act(["client.desktopApp"], "writesEnvironment"),
      cli_uninstall: act(["client.desktopApp"], "writesEnvironment"),
      set_quit_on_window_close: act(["client.desktopApp"], "writesEnvironment"),
    },
    { side: "OC", legacy: REFUSED },
  ),
  fwai_desktop_browser: byAction(
    {
      port_forwards: act(["client.browser"], "reads"),
      import_sources: act(["client.browser"], "reads"),
      forward_port: act(["client.browser"], "writesEnvironment"),
      stop_port_forward: act(["client.browser"], "writesEnvironment"),
      clear_cookies: act(["client.browser"], "writesEnvironment"),
      clear_cache: act(["client.browser"], "writesEnvironment"),
      import_cookies: act(["client.browser"], "writesEnvironment"),
    },
    { side: "OC", legacy: REFUSED },
  ),
  fwai_client_connections: byAction(
    {
      list: act(["client.connections"], "reads"),
      ssh_hosts: act(["client.connections"], "reads"),
      ssh_resolve: act(["client.connections"], "reads"),
      add: act(["client.connections"], "writesEnvironment"),
      remove: act(["client.connections"], "writesEnvironment"),
      rename: act(["client.connections"], "writesEnvironment"),
      ssh_connect: act(["client.connections"], "writesEnvironment"),
      ssh_disconnect: act(["client.connections"], "writesEnvironment"),
    },
    { side: "OC", arguments: [SECRET_REF], legacy: REFUSED },
  ),

  // Outside the IAM (the permissions design §3): upstream's feedback and thread groups, both off in fwai.
  t3_feedback: tool([], "writes", { outsideIam: true }),
  t3_thread_group: byAction(
    {
      group: act([], "writesThreads"),
      ungroup: act([], "writesThreads"),
    },
    { outsideIam: true },
  ),
};

/** The tool's rule; `undefined` for one the table does not cover. */
export const toolPermissionRule = (name: string): ToolPermissionRule | undefined =>
  Object.hasOwn(TOOL_PERMISSIONS, name) ? TOOL_PERMISSIONS[name] : undefined;

/** Every permission a rule names anywhere. */
export const toolRulePermissions = (rule: ToolPermissionRule): ReadonlyArray<FwaiPermissionId> => [
  ...rule.requires,
  ...Object.values(rule.actions ?? {}).flatMap((action) => action.requires),
  ...(rule.noAction?.requires ?? []),
  ...(rule.readsWithout?.requires ?? []),
  ...Object.values(rule.branch?.values ?? {}).flatMap((branch) => branch.requires),
  ...(rule.arguments ?? []).flatMap((argument) => argument.requires),
  ...(rule.conditions ?? []).flatMap((condition) => condition.requires),
];

/** Tools today's gates name, by how they treat them. */
export const legacyTools = (matches: (legacy: LegacyGates) => boolean): ReadonlySet<string> =>
  new Set(
    Object.entries(TOOL_PERMISSIONS)
      .filter(([, rule]) => rule.legacy !== undefined && matches(rule.legacy))
      .map(([name]) => name),
  );

/** A call of each way of using the tool: per action (or none) and per branch value. */
export const callShapes = (name: string): ReadonlyArray<Record<string, unknown>> => {
  const rule = toolPermissionRule(name);
  if (rule === undefined) return [];
  const actions: ReadonlyArray<Record<string, unknown>> =
    rule.actions === undefined
      ? [{}]
      : [
          ...Object.keys(rule.actions).map((action) => ({ action })),
          ...(rule.noAction === undefined ? [] : [{}]),
        ];
  const branch = rule.branch;
  return branch === undefined
    ? actions
    : actions.flatMap((shape) =>
        Object.keys(branch.values).map((value) => ({ ...shape, [branch.argument]: value })),
      );
};

const NESTING_MAX = 12;

const hasNestedKey = (value: unknown, key: string, depth = 0): boolean => {
  if (depth > NESTING_MAX) return true;
  if (Array.isArray(value)) return value.some((item) => hasNestedKey(item, key, depth + 1));
  if (typeof value !== "object" || value === null) return false;
  return Object.entries(value).some(
    ([name, entry]) => (name === key && given(entry)) || hasNestedKey(entry, key, depth + 1),
  );
};

const argumentMatches = (rule: ToolArgumentRule, args: Readonly<Record<string, unknown>>) => {
  const value = rule.argument === "*" ? args : args[rule.argument];
  if (rule.nestedKey !== undefined) return hasNestedKey(value, rule.nestedKey);
  const listed = rule.includes;
  if (listed !== undefined) {
    return (
      Array.isArray(value) &&
      value.some((item) => typeof item === "string" && listed.includes(item))
    );
  }
  if (rule.keys !== undefined) {
    return (
      typeof value === "object" &&
      value !== null &&
      rule.keys.some((key) => (value as Record<string, unknown>)[key] !== undefined)
    );
  }
  if (!given(value)) return false;
  return rule.equals === undefined || value === rule.equals;
};

/** Whether the call gives none of `readsWithout`'s arguments, so it only reads. */
export const readsOnly = (
  readsWithout: NonNullable<ToolPermissionRule["readsWithout"]>,
  args: Readonly<Record<string, unknown>>,
) =>
  readsWithout.arguments.every((argument) =>
    readsWithout.nullIsValue?.includes(argument) === true
      ? args[argument] === undefined
      : !given(args[argument]),
  );

/** What one call needs, how it is declared and where it runs. */
export interface ResolvedToolCall {
  readonly requires: ReadonlySet<FwaiPermissionId>;
  readonly access: McpToolAccessClass;
  readonly side: ExecutionSide;
}

/**
 * The call as the table covers it, given the facts only the handler knows; `undefined`, which a
 * check refuses, for a tool, action or argument value the table does not cover, a tool outside
 * the IAM, or a call that would need nothing. `tool_call`'s target is checked on its own.
 */
export const resolveToolCall = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  facts: ReadonlySet<ToolCondition> = new Set(),
): ResolvedToolCall | undefined => {
  const rule = toolPermissionRule(name);
  if (rule === undefined || rule.outsideIam === true) return undefined;
  let access = rule.access;
  let side = rule.side;
  const needed = new Set<FwaiPermissionId>();
  const add = (more: ToolActionRule | Omit<ToolActionRule, "access">) => {
    for (const permission of more.requires) needed.add(permission);
    if ("access" in more) access = more.access;
    if (more.side !== undefined) side = more.side;
  };

  let action: string | undefined;
  if (rule.actions !== undefined) {
    const named = args.action ?? undefined;
    if (named !== undefined && typeof named !== "string") return undefined;
    action = named ?? rule.defaultAction;
  }
  const readsWithout = rule.readsWithout;
  if (readsWithout !== undefined && readsOnly(readsWithout, args)) add(readsWithout);
  else for (const permission of rule.requires) needed.add(permission);

  if (rule.actions !== undefined) {
    if (action === undefined) {
      if (rule.noAction === undefined) return undefined;
      add(rule.noAction);
    } else {
      const actionRule = Object.hasOwn(rule.actions, action) ? rule.actions[action] : undefined;
      if (actionRule === undefined) return undefined;
      add(actionRule);
    }
  }
  if (rule.branch !== undefined) {
    const named = args[rule.branch.argument] ?? undefined;
    if (named !== undefined && typeof named !== "string") return undefined;
    const value = named ?? rule.branch.absent;
    if (!Object.hasOwn(rule.branch.values, value)) return undefined;
    add(rule.branch.values[value]!);
  }
  const applies = (actions: ReadonlyArray<string> | undefined) =>
    actions === undefined || (action !== undefined && actions.includes(action));
  for (const argument of rule.arguments ?? []) {
    if (applies(argument.actions) && argumentMatches(argument, args)) {
      for (const permission of argument.requires) needed.add(permission);
      if (argument.access !== undefined) access = argument.access;
      if (argument.side !== undefined) side = argument.side;
    }
  }
  for (const condition of rule.conditions ?? []) {
    if (applies(condition.actions) && facts.has(condition.when)) {
      for (const permission of condition.requires) needed.add(permission);
      if (condition.side !== undefined) side = condition.side;
    }
  }
  if (needed.size === 0 || access === undefined) return undefined;
  return { requires: needed, access, side };
};

/** What a call needs, all of it; `undefined` for a call the table does not cover. */
export const requiredPermissions = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  facts?: ReadonlySet<ToolCondition>,
): ReadonlySet<FwaiPermissionId> | undefined => resolveToolCall(name, args, facts)?.requires;

/** The call's `McpToolAccess` class, following the handlers' `either`s. */
export const toolAccess = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  facts?: ReadonlySet<ToolCondition>,
): McpToolAccessClass | undefined => resolveToolCall(name, args, facts)?.access;

/** Where the call runs. */
export const executionSide = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  facts?: ReadonlySet<ToolCondition>,
): ExecutionSide | undefined => resolveToolCall(name, args, facts)?.side;
