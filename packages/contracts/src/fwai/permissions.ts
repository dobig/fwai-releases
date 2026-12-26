import * as Schema from "effect/Schema";

/**
 * fwai's permissions, one "resource + action" each; a tool call needs all its tool, action and
 * arguments map to (server: mcp/fwai/permissions/toolPermissions.ts). `description` is the
 * server's English, also shown to bots; clients show `@t3tools/shared/fwaiPermissionsCopy`.
 */

export const FWAI_PERMISSION_DOMAINS = ["fwai", "chat", "link", "account", "client"] as const;
export type FwaiPermissionDomain = (typeof FWAI_PERMISSION_DOMAINS)[number];

/**
 * Whether a bot may hold it: `grantable` by its owner (or on request), `never` (⛔: not
 * grantable, not requestable, not listed to bots; kept for other principals), or `always`
 * (held by every bot and cannot be turned off).
 */
export type FwaiPermissionBotGrant = "grantable" | "never" | "always";

/**
 * The risk flags describe the permission, not each call: combine them with the call's access class
 * and action. A read, or a deny / reject / abort / revoke, never needs the confirm card a 🔑 or ⏻
 * permission otherwise asks for (the permissions design §7b, §7c).
 */
export interface FwaiPermissionSpec {
  readonly description: string;
  readonly bot: FwaiPermissionBotGrant;
  /** In the bots' default ("standard") preset. */
  readonly standard?: true;
  /** ★ Asking for it or granting it is confirmed twice. */
  readonly high?: true;
  /** ⚙ One approval changes what the environment runs from then on, for every thread. */
  readonly persistent?: true;
  /** 🔑 Issues an identity or answers for someone else; only its approving actions do. */
  readonly identity?: true;
  /** ⏻ Can cut off the caller's own run; only its writes can. */
  readonly selfCutoff?: true;
  /** Cannot be undone once done. */
  readonly irreversible?: true;
  /** Exposes the environment or its work outside it. */
  readonly exposes?: true;
  /** A sensitive read (the permissions design §3c): never in plan mode, read-only clients or collaborators. */
  readonly sensitiveRead?: true;
  /** ★ and a sensitive read only when its scope is every thread. */
  readonly sensitiveAtScopeAll?: true;
  /** Granted per MCP server or per skill rather than as a whole. */
  readonly grantedPer?: "mcpServer" | "skill";
  /** A provider's own capability (commands, file edits): its level follows the run mode. */
  readonly native?: true;
}

const grantable = (
  description: string,
  flags: Omit<FwaiPermissionSpec, "description" | "bot"> = {},
) => ({ description, bot: "grantable", ...flags }) as const satisfies FwaiPermissionSpec;
const never = (description: string, flags: Omit<FwaiPermissionSpec, "description" | "bot"> = {}) =>
  ({ description, bot: "never", ...flags }) as const satisfies FwaiPermissionSpec;

export const FWAI_PERMISSIONS = {
  // Group side, checked by the relay (the permissions design §2).
  "chat.groups.read": grantable("See the group's details, members and scheduled tasks."),
  "chat.groups.update": grantable("Rename the group.", { high: true }),
  "chat.groups.delete": grantable("Dissolve the group.", { high: true }),
  "chat.groups.transfer": grantable("Hand the group to another person.", { high: true }),
  "chat.roles.set": grantable("Make a person an admin or take admin away.", { high: true }),
  "chat.members.invite": grantable(
    "Invite contacts to the group and withdraw one's own invitations.",
    {
      high: true,
    },
  ),
  "chat.members.remove": grantable("Remove people from the group.", { high: true }),
  "chat.invitations.manage": grantable("See every pending invitation and withdraw anyone's.", {
    high: true,
  }),
  "chat.links.manage": grantable("Create, list and revoke links that join the group.", {
    high: true,
  }),
  "chat.messages.read": {
    description: "Read, search and download the group's messages and files.",
    bot: "always",
    standard: true,
  },
  "chat.messages.send": grantable("Send messages to the group.", { standard: true }),
  "chat.messages.attach": grantable("Send files to the group.", { standard: true }),
  "chat.messages.recall": grantable("Recall other people's messages.", { high: true }),
  "chat.bots.add": grantable("Add bots to the group.", { high: true }),
  "chat.bots.invoke": grantable("Wake a bot by mentioning it.", { standard: true }),
  "chat.bots.configure": grantable(
    "Change a bot's grants in the group, who may wake it, its limits, name, instructions and thread.",
  ),
  "chat.bots.pause": grantable("Pause or resume a bot, and its permission requests."),
  "chat.bots.remove": grantable("Remove a bot from the group."),
  "chat.bots.cap": grantable("Set the most any bot may do in the group."),
  "chat.bots.approve": never("Approve a bot's permission requests.", { identity: true }),
  "chat.deliveries.cancel": grantable("Cancel a request to a bot."),
  "chat.chains.stop": grantable("Stop a whole chain of bot mentions."),
  "chat.schedules.create": grantable("Create and edit the group's scheduled tasks.", {
    standard: true,
  }),
  "chat.schedules.confirm": never(
    "Confirm scheduled tasks waiting for confirmation; a bot's task follows who asked for it.",
  ),
  "chat.schedules.manage": grantable(
    "Turn the group's scheduled tasks on or off, or delete them.",
    {
      standard: true,
    },
  ),

  // Machine side: the environment, threads and work (the permissions design §3).
  "fwai.tools.discover": grantable("Find tools and call them by name.", { standard: true }),
  "fwai.output.reply": grantable("Reply to the user and submit structured output.", {
    standard: true,
  }),
  "fwai.output.render": grantable("Render and preview HTML.", { standard: true }),
  "fwai.attachments.send": grantable("Upload attachments and send them to a thread.", {
    standard: true,
  }),
  "fwai.tasks.create": grantable("Delegate tasks to subagents.", { standard: true }),
  "fwai.tasks.get": grantable("Check on delegated tasks and wait for background work.", {
    standard: true,
  }),
  "fwai.tasks.cancel": grantable("Cancel delegated tasks.", { standard: true }),
  "fwai.workflows.run": never("Start, signal and stop workflow runs."),
  "fwai.threads.read": grantable("Read, list, search and wait on threads.", {
    sensitiveAtScopeAll: true,
  }),
  "fwai.threads.message": grantable("Send messages to threads and manage their queues.", {
    high: true,
  }),
  "fwai.threads.answer": grantable("Answer, deny or dismiss a thread's pending requests."),
  "fwai.threads.approve": never("Approve a thread's pending requests for the one who asked.", {
    high: true,
    identity: true,
  }),
  "fwai.threads.stop": grantable("Interrupt or stop threads."),
  "fwai.threads.update": grantable("Rename, organize, fork, merge back and move threads."),
  "fwai.threads.delete": grantable("Delete threads.", { high: true }),
  "fwai.threads.rollback": grantable("Roll threads back, removing turns and restoring files.", {
    high: true,
  }),
  "fwai.threads.configure": grantable("Change a thread's model, modes and settings.", {
    high: true,
  }),
  "fwai.threads.escalate": grantable(
    "Raise a thread's run mode above its current one, never above the caller's own.",
    { high: true },
  ),
  "fwai.threads.create": grantable("Start new threads.", { high: true }),
  "fwai.threads.share": grantable("Share threads with other accounts.", { high: true }),
  "fwai.shares.approve": never("Approve shares an agent proposed.", {
    high: true,
    identity: true,
  }),
  "fwai.threads.export": never("Copy threads to the account's other environments.", { high: true }),
  "fwai.workspace.export": never("Include a thread's code, uncommitted changes too, in a copy.", {
    high: true,
  }),
  "fwai.threads.import": never("Import threads, model history included."),
  "fwai.links.read": never("See linked threads and their activity."),
  "fwai.links.assign": never("Assign work to linked threads."),
  "fwai.projects.read": grantable("List and read projects."),
  "fwai.projects.write": grantable("Create, clone and change projects.", { high: true }),
  "fwai.projects.delete": grantable("Delete projects.", { high: true }),
  "fwai.worktrees.read": grantable("List worktrees and see their status.", { standard: true }),
  "fwai.worktrees.write": grantable("Create worktrees for a project's repositories."),
  "fwai.worktrees.handoff": grantable("Move this thread's work to a worktree.", { standard: true }),
  "fwai.browser.list": grantable("List every open browser tab."),
  "fwai.browser.view": grantable("See browser tabs and take snapshots.", { standard: true }),
  "fwai.browser.use": grantable("Open, navigate and act in browser tabs.", { standard: true }),
  "fwai.browser.evaluate": grantable("Run JavaScript in browser tabs.", {
    standard: true,
    high: true,
  }),
  "fwai.browser.upload": grantable("Upload files to web pages.", { standard: true, high: true }),
  "fwai.devices.view": grantable("List devices and take screenshots.", { standard: true }),
  "fwai.devices.control": grantable("Open and close devices.", { standard: true, high: true }),
  "fwai.pulls.read": grantable("Read pull requests, their review guides and CI logs.", {
    standard: true,
  }),
  "fwai.pulls.write": grantable("Create, update and reply on pull requests.", {
    standard: true,
    high: true,
  }),
  "fwai.pulls.review": grantable("Review pull requests.", { standard: true }),
  "fwai.pulls.approveWorkflows": grantable(
    "Let a pull request's waiting workflow runs start, a fork's too.",
    { high: true },
  ),
  "fwai.pulls.merge": grantable("Merge pull requests.", { high: true }),
  "fwai.pulls.watch": grantable("Watch pull requests after the request ends."),
  "fwai.pulls.link": grantable("Link pull requests to threads."),
  "fwai.pulls.configure": grantable("Write pull requests' review guides.", { high: true }),
  "fwai.ci.rerun": grantable("Rerun CI checks.", { standard: true }),
  "fwai.issues.read": grantable("Read and list issues.", { standard: true }),
  "fwai.issues.write": grantable("Create, edit, comment on and close issues.", { standard: true }),
  "fwai.issues.link": grantable("Link issues to threads.", { standard: true }),
  "fwai.schedules.read": grantable("List the environment's scheduled tasks."),
  "fwai.schedules.write": grantable("Create, change and delete the environment's scheduled tasks."),
  "fwai.schedules.run": grantable("Run a scheduled task now."),
  "fwai.schedules.webhook": never("Read a task's webhook deliveries and rotate its secret URL.", {
    identity: true,
  }),
  "fwai.secrets.list": grantable("List the vault's entries, never their values.", { high: true }),
  "fwai.secrets.use": grantable("Ask for secrets and pass them to tools.", { high: true }),
  "fwai.environment.read": grantable("Read the environment's preferences, MCP servers and theme."),
  "fwai.environment.configure": grantable("Change the environment's preferences and theme.", {
    high: true,
  }),
  "fwai.mcpServers.configure": never("Add, change and remove MCP servers.", {
    high: true,
    persistent: true,
  }),
  "fwai.mcp.external": grantable("Use the owner's other MCP servers.", {
    high: true,
    grantedPer: "mcpServer",
  }),
  "fwai.skills.use": grantable("Use the provider's skills.", {
    standard: true,
    grantedPer: "skill",
  }),
  "fwai.agent.act": grantable("Act through the owner's personal agent.", { high: true }),
  "fwai.workspace.read": grantable("Read the workspace's files.", { standard: true }),
  "fwai.workspace.write": grantable("Change the workspace's files.", { high: true, native: true }),
  "fwai.shell.exec": grantable("Run commands.", { high: true, native: true }),
  "fwai.host.read": never("Read files outside the workspace."),
  "fwai.network.egress": never("Reach the internet."),

  // Machine side: settings, providers, credentials, remote access and ops (the permissions design §3a).
  "fwai.settings.read": grantable("Read the environment's settings and keybindings."),
  "fwai.settings.write": grantable(
    "Change the environment's ordinary settings, keybindings and every client's preferences.",
  ),
  "fwai.settings.security": never(
    "Change settings that decide what agents may do, such as run modes, browser and device access, MCP servers and skills.",
    { high: true, persistent: true },
  ),
  "fwai.settings.scripts": never("Change the scripts the server runs for projects and worktrees.", {
    high: true,
    persistent: true,
  }),
  "fwai.privacy.all": never("Read and change privacy choices for every client.", { high: true }),
  "fwai.providers.read": grantable("List providers and their install and sign-in status."),
  "fwai.providers.configure": never("Add, change, turn off and remove providers.", {
    high: true,
    persistent: true,
    selfCutoff: true,
  }),
  "fwai.providers.install": never("Install, upgrade and uninstall providers.", {
    high: true,
    selfCutoff: true,
  }),
  "fwai.providers.auth": never("Sign providers in and out on the server.", {
    high: true,
    selfCutoff: true,
  }),
  "fwai.providers.feedback": grantable("Send a thread's history to its provider as feedback.", {
    high: true,
  }),
  "fwai.credentials.read": grantable("See which credentials are set.", { sensitiveRead: true }),
  "fwai.credentials.write": grantable(
    "Set forge tokens, CLI sign-ins, API keys and issue trackers.",
    { high: true },
  ),
  "fwai.vault.read": grantable("List the vault and its sync and approvals.", {
    sensitiveRead: true,
  }),
  "fwai.vault.write": grantable("Add, change and delete vault entries.", { high: true }),
  "fwai.vault.sync": grantable("Join, leave and rotate the vault's sync.", { high: true }),
  "fwai.vault.approve": never("Answer requests to use the vault.", {
    high: true,
    identity: true,
  }),
  "fwai.connect.read": grantable("See Connect's status and connected clients."),
  "fwai.connect.manage": grantable(
    "Change Connect's preferences and revoke clients, devices and pairing links.",
    { high: true, exposes: true },
  ),
  "fwai.pairing.create": never("Create pairing, invite and guest links.", {
    high: true,
    identity: true,
    exposes: true,
  }),
  "fwai.desktop.read": grantable("See the desktop host's settings and network."),
  "fwai.desktop.network": never("Change how the desktop host is reached, which may restart it.", {
    high: true,
    selfCutoff: true,
    exposes: true,
  }),
  "fwai.localExec.read": grantable("See the user's computers and their command history."),
  "fwai.localExec.run": never("Run commands on the user's own computer.", { high: true }),
  "fwai.localExec.approve": never("Approve or stop commands on the user's computer.", {
    high: true,
    identity: true,
  }),
  "fwai.localExec.configure": never("Turn running on the user's computer on or off.", {
    high: true,
    persistent: true,
  }),
  "fwai.sync.read": grantable("See folder sync and its snapshots."),
  "fwai.sync.manage": grantable("Pause, resume, flush and remove folder syncs."),
  "fwai.sync.create": never("Sync any local folder to this environment.", {
    high: true,
    persistent: true,
  }),
  "fwai.sync.deletions": grantable("Confirm or discard deletions a sync is holding.", {
    high: true,
    irreversible: true,
  }),
  "fwai.snapshots.restore": grantable("Take and restore snapshots.", { high: true }),
  "fwai.projects.publish": grantable("Publish projects to a forge, publicly too.", {
    high: true,
    exposes: true,
  }),
  "fwai.projects.layoutCommands": never("Approve commands a project's layout runs.", {
    high: true,
    persistent: true,
    identity: true,
  }),
  "fwai.workflows.define": never("Save and delete workflow definitions.", {
    high: true,
    persistent: true,
  }),
  "fwai.linkGroups.read": grantable("List link groups and their chains."),
  "fwai.linkGroups.manage": grantable("Create, change, pause and end link groups."),
  "fwai.agentSessions.read": grantable("Scan the sessions of other CLIs on this machine.", {
    sensitiveRead: true,
  }),
  "fwai.agentSessions.import": grantable("Import other CLIs' sessions as threads.", {
    high: true,
  }),
  "fwai.ops.read": grantable(
    "Read notifications, storage, diagnostics, speech models, device hosts, updates and usage.",
  ),
  "fwai.ops.manage": grantable("Clear notifications, clean up storage and manage speech models."),
  "fwai.usage.spend": never("Spend a usage reset credit.", { high: true, irreversible: true }),
  "fwai.server.restart": never("Update or restart the server, or reclaim its database.", {
    high: true,
    selfCutoff: true,
  }),
  "fwai.processes.signal": never("Send signals to processes.", { high: true, selfCutoff: true }),
  "fwai.deviceHosts.configure": never("Add, change, test and remove device hosts.", {
    high: true,
    persistent: true,
  }),
  "fwai.gateway.configure": grantable(
    "Change the gateway's routing and project, or disconnect it.",
    {
      high: true,
    },
  ),
  "fwai.personalAgent.read": grantable("See the personal agent's settings."),
  "fwai.personalAgent.configure": never("Change the personal agent and what it may do.", {
    high: true,
  }),
  "fwai.groupAi.read": grantable(
    "See this environment's bots and their requests in every group, and open their threads.",
    { sensitiveRead: true },
  ),
  "fwai.plugins.read": grantable(
    "List the environment's plugins and read their manifests, agent guides and kvSchemas.",
  ),
  "fwai.plugins.data.read": grantable("Read the stored data of enabled plugins.", {
    sensitiveRead: true,
  }),
  "fwai.plugins.data.write": grantable("Write and delete the stored data of enabled plugins."),
  "fwai.plugins.manage": never(
    "Create plugins and stage their new revisions for approval, and turn off or remove plugins an agent created.",
  ),
  // No group chat AI gets plugin tools; not sensitive: the owner approved this code for unasked use.
  "fwai.plugins.tools.query": never("Run the read-only tools of enabled plugins."),
  "fwai.plugins.tools.call": never("Run any tool of enabled plugins."),

  // The owner's account, only through the client that started the turn (the permissions design §3a).
  "account.chat.read": never("Read all of the owner's chats.", { sensitiveRead: true }),
  "account.chat.send": never("Send, edit and recall the owner's messages.", { high: true }),
  "account.chat.clear": never("Clear chats and turn chat off for the account.", {
    high: true,
    irreversible: true,
  }),
  "account.chat.social": never("Create groups, invite people and change the owner's contacts.", {
    high: true,
    identity: true,
  }),
  "account.bots.manage": never("Change, pause and resume the owner's bots and their requests."),
  "account.schedules": never("Turn on, confirm and delete group scheduled tasks.", {
    identity: true,
  }),
  "account.sharing": never("Approve organization sharing and accept invitations.", {
    identity: true,
  }),
  "account.personalAgent": never("Decide colleagues' requests to the personal agent.", {
    identity: true,
  }),
  "account.environments": never("Link and unlink the account's environments.", {
    high: true,
    selfCutoff: true,
  }),
  "account.cloud": never("Turn the cloud environment on or off.", {
    high: true,
    selfCutoff: true,
  }),
  "account.gateway": never(
    "Read gateway quota and colleagues, and approve the gateway's sign-in.",
    {
      high: true,
      identity: true,
    },
  ),
  "account.providers.signIn": never("Sign providers in through the browser.", { high: true }),
  "account.connect": never("Turn Connect on or off and approve devices.", {
    high: true,
    identity: true,
    selfCutoff: true,
  }),

  // The client that started the turn (the permissions design §3a).
  "client.info": never("See which client the user is on."),
  "client.preferences": never("Read and change this client's preferences."),
  "client.privacy": never("Read and change this client's privacy choices.", { high: true }),
  "client.desktopApp": never("Update the desktop app and install its CLI.", {
    high: true,
    selfCutoff: true,
  }),
  "client.browser": never("Forward ports, clear browser data and import cookies.", { high: true }),
  "client.connections": never("Add, remove and connect saved connections.", { high: true }),
} as const satisfies Record<string, FwaiPermissionSpec>;

export type FwaiPermissionId = keyof typeof FWAI_PERMISSIONS;

export const FWAI_PERMISSION_IDS = Object.keys(FWAI_PERMISSIONS) as ReadonlyArray<FwaiPermissionId>;

export const FwaiPermissionId = Schema.Literals(
  FWAI_PERMISSION_IDS as [FwaiPermissionId, ...Array<FwaiPermissionId>],
);

export const fwaiPermissionSpec = (id: FwaiPermissionId): FwaiPermissionSpec =>
  FWAI_PERMISSIONS[id];

export const fwaiPermissionDomain = (id: FwaiPermissionId): FwaiPermissionDomain =>
  id.slice(0, id.indexOf(".")) as FwaiPermissionDomain;
