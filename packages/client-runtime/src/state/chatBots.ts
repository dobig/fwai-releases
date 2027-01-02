// fwai: group AIs as web and mobile both show them: who may do what, how a reply came about,
// and the copy for it. Everything here is derived from the relay's group state and the
// timeline; nothing is kept.
import {
  CHAT_BOT_CHAIN_HOPS_MAX,
  type ChatBot,
  type ChatBotDeliveryFailure,
  type ChatBotDeliverySummary,
  type ChatBotMentionOutcome,
  type ChatBotMentionPolicy,
  type ChatBotScheduleDisplay,
  type ChatBotSchedule,
  type ChatBotStatus,
  type ChatMessage,
  CHAT_BOT_WEBHOOK_SCHEDULE,
  chatScheduleIsPending,
  type FwaiChatBotBindErrorReason,
  FWAI_CHAT_BOT_DELIVERY_THREAD_PREFIX,
} from "@t3tools/contracts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { chatGroupAllows, type ChatGroupAccess } from "./chatGroups.ts";

export const CHAT_BOT_COPY = {
  ai: msg({ context: "short badge, an AI member of a group chat" })`AI`,
  ais: msg({ context: "section title, AI members of a group chat" })`AI`,
  addAi: msg({ context: "button, add an AI to a group chat" })`Add AI`,
  addAiTitle: msg({ context: "dialog title" })`Add AI`,
  aiName: msg({ context: "field label, the AI's name in the group" })`Name`,
  aiNamePlaceholder: msg({ context: "placeholder, an example AI name" })`e.g. Planner`,
  instructions: msg({
    context: "field label, what an AI's owner tells it: its role, purpose and how to use it",
  })`Instructions`,
  instructionsPlaceholder: msg(
    "e.g. Answer only questions about expense claims. Keep replies short and friendly.",
  ),
  instructionsPublic: msg({
    context: "switch, group members can read an AI's instructions",
  })`Visible to group members`,
  runsOn: msg({ context: "field label, the computer an AI works on" })`Runs on`,
  noTunnel: msg({ context: "option suffix" })`fwai Connect is off`,
  noTunnelHint: msg(
    "Turn on fwai Connect for this environment first: the group reaches the AI through it.",
  ),
  noOwnEnvironment: msg("Connect one of your own environments to add an AI."),
  thread: msg({ context: "field label, the thread an AI works in" })`Thread`,
  newThread: msg({ context: "option, start a new thread for the AI" })`New thread (recommended)`,
  existingThread: msg({
    context: "option, use one of your threads for the AI",
  })`Use an existing thread`,
  existingThreadDetail: msg(
    "Each group request runs in its own side chat of this thread, which starts from the thread's history.",
  ),
  project: msg({ context: "field label" })`Project`,
  model: msg({ context: "field label, the AI model a group AI runs on" })`Model`,
  noThreads: msg("No threads to use here."),
  add: msg({ context: "button, add the AI" })`Add`,
  adding: msg("Adding…"),
  aiSettings: msg({ context: "dialog title" })`AI settings`,
  viewSettings: msg({ context: "menu item, read an AI's settings" })`View settings`,
  settings: msg({ context: "menu item" })`Settings`,
  onlyOwnerChanges: msg("Only its owner can change these settings."),
  whoCanMention: msg({ context: "setting label" })`Who can mention it`,
  mentionAll: msg({ context: "option, who can mention an AI" })`Everyone`,
  mentionOrg: msg({ context: "option, who can mention an AI" })`My organization`,
  mentionSelected: msg({ context: "option, who can mention an AI" })`Chosen people`,
  scheduleDisplay: msg({
    context: "setting label, how a group shows the messages an AI's scheduled tasks post",
  })`Scheduled task messages`,
  scheduleDisplayCard: msg({
    context: "option, every run of a scheduled task merged into one card in the group",
  })`Merged card`,
  scheduleDisplayInline: msg({
    context:
      "option, each run of a scheduled task stays where it was posted as one line that expands",
  })`Folded in place`,
  scheduleDisplayFull: msg({
    context: "option, each run of a scheduled task shown in full like any message",
  })`Expanded`,
  concurrentDeliveries: msg({
    context: "setting label, how many group requests an AI works on at the same time",
  })`Requests at once`,
  fewerConcurrentDeliveries: msg({
    context: "button, lower how many group requests an AI works on at the same time",
  })`Fewer requests at once`,
  moreConcurrentDeliveries: msg({
    context: "button, raise how many group requests an AI works on at the same time",
  })`More requests at once`,
  pause: msg({ context: "button or switch, stop an AI taking group messages for now" })`Pause`,
  resume: msg({ context: "button, let a paused AI take group messages again" })`Resume`,
  removeFromGroup: msg({ context: "button, take an AI out of a group" })`Remove from group`,
  removeConfirm: msg({ context: "button, confirm taking an AI out of a group" })`Remove`,
  removeDetail: msg(
    "Work in progress stops and its scheduled tasks are deleted. Its earlier messages stay. The thread on its owner's computer is not touched. To use it again, add it again.",
  ),
  statusActive: msg({ context: "AI status" })`Online`,
  statusPaused: msg({ context: "AI status" })`Paused`,
  statusSuspended: msg({ context: "AI status, turned off by an organization setting" })`Turned off`,
  statusOffline: msg({ context: "AI status" })`Offline`,
  statusInvalid: msg({ context: "AI status, its thread is gone" })`Unavailable`,
  statusRemoved: msg({ context: "AI status" })`Removed`,
  done: msg({ context: "button, close a dialog" })`Done`,
  working: msg({ context: "an AI is working on a request" })`Working`,
  queued: msg({ context: "an AI request waits its turn" })`Waiting its turn`,
  background: msg({
    context: "an AI's turn ended while work it started still runs",
  })`In the background`,
  stop: msg({ context: "button, stop an AI's work" })`Stop`,
  cancel: msg({ context: "button, cancel an AI's waiting request" })`Cancel`,
  stopChain: msg({ context: "button, stop every AI in a chain of replies" })`Stop chain`,
  chainStopped: msg("Stopped the chain. Its unfinished AI work is cancelled."),
  schedules: msg({ context: "section title" })`Scheduled tasks`,
  scheduleOff: msg({ context: "label, a scheduled task is paused" })`Paused`,
  deleteSchedule: msg({ context: "button" })`Delete`,
  scheduleWaiting: msg({
    context: "label, a group scheduled task waits for a group owner or admin to confirm it",
  })`Waiting for confirmation`,
  confirmSchedule: msg({
    context: "button, confirm a group scheduled task so it may run",
  })`Confirm`,
  declineSchedule: msg({
    context: "button, refuse and delete a group scheduled task that waits for confirmation",
  })`Decline`,
  confirmScheduleTitle: msg({ context: "dialog title" })`Confirm scheduled task?`,
  scheduleWhen: msg({ context: "field label, when a scheduled task runs" })`When`,
  schedulePrompt: msg({ context: "field label, what a scheduled task asks the AI to do" })`Prompt`,
  scheduleMadeBy: msg({ context: "field label, who made a scheduled task" })`Made by`,
  pauseSchedule: msg({ context: "button, pause a scheduled task" })`Pause`,
  resumeSchedule: msg({ context: "button, resume a scheduled task" })`Resume`,
  scheduleTrigger: msg({ context: "chip, a reply started by a scheduled task" })`Scheduled task`,
  unbind: msg({ context: "button, take this thread out of its group" })`Unbind`,
  unbindDetail: msg(
    "The AI leaves the group and its scheduled tasks are deleted. This thread stays as it is.",
  ),
  groupAi: msg({ context: "label, this thread is an AI in a group chat" })`Group AI`,
  openGroup: msg({
    context: "menu item, open the group chat this thread is the AI of",
  })`Open group`,
  removed: msg({ context: "badge, an AI no longer in the group" })`Removed`,
  partialMention: msg("Some mentioned AIs did not run."),
  openThread: msg({ context: "menu item, open the thread an AI works in" })`Open its thread`,
  shareBlockedTitle: msg("This thread works for a group"),
  agentShareBlockedTitle: msg("This conversation is only yours"),
  agentShareBlockedDetail: msg(
    "fwai Bot's own conversation cannot be shared. Share the thread of a task it started instead.",
  ),
  requestShareBlockedDetail: msg(
    "It ran a group chat request, so sharing it would let others read the group.",
  ),
  shareBlockedDetail: msg(
    "It is a group chat's AI, so sharing it would let others read the group. Unbind it from the group first.",
  ),
  joinAiNote: msg("AIs in the group read its messages when someone mentions them."),
  yourAi: msg({ context: "this AI belongs to the reader" })`Your AI`,
  inYourThread: msg("In your thread"),
  waitingForYou: msg({
    context: "an AI waits for the reader to approve something",
  })`Waiting for your approval`,
  retry: msg({ context: "button, run a failed AI request again" })`Retry`,
  openRequest: msg({
    context: "button, open the thread where a failed AI request ran, for the AI's owner",
  })`Open`,
  reviewApproval: msg({
    context:
      "button, for an AI's owner: open the side chat where its request waits for their approval",
  })`Review`,
  openSideChat: msg({
    context: "button on an AI's reply in a group, for the AI's owner: open the side chat it ran in",
  })`Side chat`,
};

/** Whose AI this is, as the reader sees it: "Your AI" for their own. */
export function chatBotOwnerText(
  bot: Pick<ChatBot, "ownerUserId" | "ownerUsername">,
  selfId: string | null,
  resolve: M = mSource,
): string {
  return bot.ownerUserId === selfId
    ? resolve(CHAT_BOT_COPY.yourAi)
    : chatBotCopy.ownersAi(bot.ownerUsername ?? resolve(msg("Someone")), resolve);
}

/** Copy that carries a value. */
export const chatBotCopy = {
  aiCount: (count: number, resolve: M = mSource) =>
    count === 1
      ? resolve(msg({ context: "number of AIs in a group" })`1 AI`)
      : resolve(msg({ context: "number of AIs in a group" })`${{ count }} AIs`),
  addDetail: (group: string, resolve: M = mSource) =>
    resolve(msg`Mention it in ${{ group }} and it works on your computer.`),
  externalMembers: (count: number, resolve: M = mSource) =>
    count === 1
      ? resolve(msg`1 member of this group is outside your organization.`)
      : resolve(msg`${{ count }} members of this group are outside your organization.`),
  ownersAi: (owner: string, resolve: M = mSource) =>
    resolve(msg({ context: "whose AI this is" })`${{ owner }}'s AI`),
  removeTitle: (name: string, resolve: M = mSource) =>
    resolve(msg`Remove ${{ name }} from the group?`),
  removeFromGroupTitle: (name: string, group: string, resolve: M = mSource) =>
    resolve(
      msg({
        context: "confirm title, unbind an AI from one of the group chats it is in",
      })`Remove ${{
        name,
      }} from ${{ group }}?`,
    ),
  groupAiOf: (group: string, resolve: M = mSource) =>
    resolve(msg({ context: "label on a thread bound to a group chat" })`AI in ${{ group }}`),
  groupAiInCount: (count: number, resolve: M = mSource) =>
    resolve(
      msg({ context: "label on a thread that is the AI of several group chats" })`AI in ${{
        count,
      }} groups`,
    ),
  groupAiInGroups: (count: number, groups: string, resolve: M = mSource) =>
    resolve(
      msg({
        context: "tooltip on a thread that is the AI of several group chats, then their names",
      })`AI in ${{ count }} groups: ${{ groups }}`,
    ),
  tookFor: (duration: string, resolve: M = mSource) =>
    resolve(msg({ context: "an AI reply, how long it took" })`took ${{ duration }}`),
  workingIn: (owner: string, resolve: M = mSource) => resolve(msg`In ${{ owner }}'s thread`),
  backgroundDoing: (note: string, resolve: M = mSource) =>
    resolve(
      msg({
        context: "an AI's work still runs after its turn; what that work does",
      })`In the background: ${{ note }}`,
    ),
  backgroundDoingMore: (note: string, more: number, resolve: M = mSource) =>
    resolve(
      msg({
        context: "an AI's work still runs after its turn; the first task and how many others",
      })`In the background: ${{ note }} (+${{ more }})`,
    ),
  waitingFor: (owner: string, resolve: M = mSource) =>
    resolve(
      msg({
        context: "an AI waits for its owner to approve something",
      })`Waiting for ${{ owner }} to approve`,
    ),
  mentionedBy: (person: string, resolve: M = mSource) =>
    resolve(msg({ context: "chip, who woke an AI" })`${{ person }} mentioned it`),
  wokenBy: (bot: string, root: string, resolve: M = mSource) =>
    resolve(
      msg({
        context: "chip, an AI woken by another AI, and who started it",
      })`Woken by ${{ bot }} · from ${{ root }}`,
    ),
  wokenByBot: (bot: string, resolve: M = mSource) =>
    resolve(
      msg({
        context: "chip, an AI woken by another AI; who started it is not shown",
      })`Woken by ${{ bot }}`,
    ),
  scheduledBy: (task: string, resolve: M = mSource) =>
    resolve(msg({ context: "chip, a reply started by a scheduled task" })`Scheduled: ${{ task }}`),
  hop: (hop: number, resolve: M = mSource) =>
    resolve(
      msg({
        context: "chip, step in a chain of AI replies",
      })`Chain ${{ hop }}/${{ max: CHAT_BOT_CHAIN_HOPS_MAX }}`,
    ),
  woke: (bot: string, resolve: M = mSource) =>
    resolve(msg({ context: "chip, this reply mentioned another AI" })`Woke ${{ bot }}`),
  scheduleLine: (bot: string, when: string, creator: string, resolve: M = mSource) =>
    resolve(
      msg({ context: "a scheduled task's details" })`${{ bot }} · ${{ when }} · by ${{ creator }}`,
    ),
  failed: (bot: string, resolve: M = mSource) =>
    resolve(
      msg({
        context: "note under a group message: the AI it asked did not answer, its request failed",
      })`${{ bot }} couldn't reply this time`,
    ),
  offlineStarter: (bot: string, resolve: M = mSource) =>
    resolve(
      msg({
        context: "note under the reader's message: the AI they asked is offline, its reply waits",
      })`${{ bot }}'s environment is offline. It will reply once it's back.`,
    ),
  /** `environment`: the label of the owner's environment the AI runs on, when known. */
  offlineOwner: (environment: string | null, resolve: M = mSource) =>
    environment === null
      ? resolve(
          msg({
            context: "note to an AI's owner: their computer running it is offline",
          })`Your fwai is offline. Open fwai or run ${{ command: "fwai up" }} and it will reply.`,
        )
      : resolve(
          msg({
            context: "note to an AI's owner: their computer running it is offline",
          })`Your fwai (${{ environment }}) is offline. Open fwai or run ${{ command: "fwai up" }} and it will reply.`,
        ),
  retrying: (bot: string, resolve: M = mSource) =>
    resolve(
      msg({
        context: "note under a group message: a failed AI request is being run again",
      })`${{ bot }} is trying again`,
    ),
};

/** Why an AI request failed, for whoever started it and the AI's owner. */
export function chatBotFailureReasonText(
  reason: ChatBotDeliveryFailure["reason"],
  resolve: M = mSource,
): string {
  switch (reason) {
    case "model_error":
      return resolve(msg("The model returned an error."));
    case "timeout":
      return resolve(msg("It ran out of time, or waited too long for approval."));
    case "task_gone":
      return resolve(msg("Its scheduled task was deleted."));
    case "thread_gone":
      return resolve(msg("Its thread is gone."));
    case "unknown":
      return resolve(msg("Something went wrong."));
  }
}

export function chatBotStatusText(status: ChatBotStatus, resolve: M = mSource): string {
  switch (status) {
    case "active":
      return resolve(CHAT_BOT_COPY.statusActive);
    case "paused":
      return resolve(CHAT_BOT_COPY.statusPaused);
    case "suspended":
      return resolve(CHAT_BOT_COPY.statusSuspended);
    case "offline":
      return resolve(CHAT_BOT_COPY.statusOffline);
    case "invalid":
      return resolve(CHAT_BOT_COPY.statusInvalid);
    case "removed":
      return resolve(CHAT_BOT_COPY.statusRemoved);
  }
}

/**
 * What the sender sees under a message that named an AI it did not wake. Neutral on purpose:
 * `unavailable` covers blocks and "who can mention" alike (G37.3).
 */
export function chatBotMentionNoticeText(
  outcome: ChatBotMentionOutcome["outcome"],
  name: string,
  resolve: M = mSource,
): string | null {
  switch (outcome) {
    case "queued":
      return null;
    case "paused":
      return resolve(msg`${{ name }} is paused and did not get this message.`);
    case "unavailable":
      return resolve(msg`${{ name }} is not available to you right now.`);
    case "limited":
      return resolve(msg`${{ name }} is busy. Try again in a minute.`);
  }
}

export function chatBindFailureText(
  reason: FwaiChatBotBindErrorReason,
  resolve: M = mSource,
): string {
  switch (reason) {
    case "relay_unavailable":
      return resolve(msg("Could not reach fwai Connect from this environment."));
    case "no_tunnel":
      return resolve(CHAT_BOT_COPY.noTunnelHint);
    case "name_taken":
      return resolve(msg("Someone or an AI in this group already has this name."));
    case "thread_bound":
      return resolve(msg("This thread is already an AI in this group."));
    case "bot_limit":
      return resolve(msg("This group has as many AIs as it may."));
    case "not_member":
      return resolve(msg("You are not in this group."));
    case "not_allowed":
      return resolve(msg("You cannot add an AI to this group."));
    case "external_not_allowed":
      return resolve(
        msg("Your organization does not allow its AIs in groups with outside members."),
      );
    case "dissolved":
      return resolve(msg("This group was dissolved."));
    case "thread_not_found":
      return resolve(msg("This thread is gone."));
    case "thread_archived":
      return resolve(msg("This thread is archived."));
    case "thread_shared":
      return resolve(
        msg(
          "This thread is shared with others, who would read the group through it. Stop sharing it first.",
        ),
      );
    case "subagent_thread":
      return resolve(msg("Another agent runs this thread."));
    case "personal_agent_thread":
      return resolve(msg("fwai Bot's threads cannot work for a group."));
    case "thread_linked":
      return resolve(
        msg(
          "This thread is in a link group, whose members would read the group. Remove it from the link group first.",
        ),
      );
    case "project_not_found":
      return resolve(msg("This project is gone."));
    case "no_default_model":
      return resolve(msg("Set a default model for this project first."));
    case "model_provider_disabled":
      return resolve(msg("This model's provider is turned off here or in this project."));
    case "model_provider_not_ready":
      return resolve(
        msg("This model's provider is not ready here. Check it in Settings, or pick another."),
      );
    case "bot_not_found":
      return resolve(msg("This AI is no longer in the group."));
    case "not_grantable":
      return resolve(msg("An AI cannot be given one of these permissions."));
    case "unconfirmed_high_risk":
      return resolve(msg("Confirm each high-risk permission before granting it."));
    case "failed":
      return resolve(msg("Could not add the AI. Try again."));
  }
}

export const CHAT_BOT_MENTION_POLICIES: ReadonlyArray<ChatBotMentionPolicy> = [
  "all_members",
  "org_members_only",
  "selected",
];

export const CHAT_BOT_SCHEDULE_DISPLAYS: ReadonlyArray<ChatBotScheduleDisplay> = [
  "card",
  "inline",
  "full",
];

export function chatBotScheduleDisplayText(
  display: ChatBotScheduleDisplay,
  resolve: M = mSource,
): string {
  switch (display) {
    case "card":
      return resolve(CHAT_BOT_COPY.scheduleDisplayCard);
    case "inline":
      return resolve(CHAT_BOT_COPY.scheduleDisplayInline);
    case "full":
      return resolve(CHAT_BOT_COPY.scheduleDisplayFull);
  }
}

export function chatBotMentionPolicyText(
  policy: ChatBotMentionPolicy,
  resolve: M = mSource,
): string {
  switch (policy) {
    case "all_members":
      return resolve(CHAT_BOT_COPY.mentionAll);
    case "org_members_only":
      return resolve(CHAT_BOT_COPY.mentionOrg);
    case "selected":
      return resolve(CHAT_BOT_COPY.mentionSelected);
  }
}

// Who may do what. The relay decides; these only keep controls off for people it would refuse.

/** AIs still in the group, oldest first. */
export function chatLiveBots(bots: ReadonlyArray<ChatBot>): ReadonlyArray<ChatBot> {
  return bots.filter((bot) => bot.status !== "removed");
}

/**
 * Takes requests: `offline` too, since the relay keeps them queued until its environment is back
 * and only the members' read says `offline`.
 */
export function chatBotTakesRequests(status: ChatBotStatus): boolean {
  return status === "active" || status === "offline";
}

/** Its owner may pause it, or resume it. */
export function chatBotPausable(status: ChatBotStatus): boolean {
  return chatBotTakesRequests(status) || status === "paused";
}

/** Only its owner changes how an AI works. */
export function chatCanEditBot(bot: Pick<ChatBot, "ownerUserId">, selfId: string | null) {
  return selfId !== null && bot.ownerUserId === selfId;
}

/** Its owner, or the group's owner and admins. */
export function chatCanRemoveBot(
  bot: Pick<ChatBot, "ownerUserId">,
  selfId: string | null,
  access: ChatGroupAccess,
) {
  return chatCanEditBot(bot, selfId) || chatGroupAllows(access, "chat.bots.remove");
}

/** Its bot's owner, whoever started the chain, or the group's owner and admins. */
export function chatCanCancelDelivery(
  delivery: Pick<ChatBotDeliverySummary, "rootUserId">,
  bot: Pick<ChatBot, "ownerUserId"> | undefined,
  selfId: string | null,
  access: ChatGroupAccess,
) {
  if (selfId === null) return false;
  return (
    delivery.rootUserId === selfId ||
    bot?.ownerUserId === selfId ||
    chatGroupAllows(access, "chat.deliveries.cancel")
  );
}

/**
 * Whoever started the chain, the owner of any AI in it, or the group's owner and admins, as the
 * relay judges (G31.2). AIs earlier in the chain have finished, so they are read back from the
 * loaded replies along `replyToSeq`; one outside the loaded page is not counted.
 */
export function chatCanStopChain(
  chainId: string,
  deliveries: ReadonlyArray<ChatBotDeliverySummary>,
  bots: ReadonlyArray<ChatBot>,
  selfId: string | null,
  access: ChatGroupAccess,
  messages: ReadonlyMap<number, ChatMessage> = new Map(),
) {
  if (selfId === null) return false;
  if (chatGroupAllows(access, "chat.chains.stop")) return true;
  const ownerOf = (botId: string) => bots.find((bot) => bot.id === botId)?.ownerUserId;
  for (const delivery of deliveries) {
    if (delivery.chainId !== chainId) continue;
    if (delivery.rootUserId === selfId || ownerOf(delivery.botId) === selfId) return true;
    const seen = new Set<number>();
    let step = messages.get(delivery.triggerSeq);
    while (step !== undefined && step.authorKind === "bot" && !seen.has(step.seq)) {
      seen.add(step.seq);
      if (ownerOf(step.authorId) === selfId) return true;
      step = step.replyToSeq === null ? undefined : messages.get(step.replyToSeq);
    }
  }
  return false;
}

/** Its creator, its AI's owner, or the group's owner and admins. */
export function chatCanManageSchedule(
  schedule: Pick<ChatBotSchedule, "creatorUserId">,
  bot: Pick<ChatBot, "ownerUserId"> | undefined,
  selfId: string | null,
  access: ChatGroupAccess,
) {
  if (selfId === null) return false;
  return (
    schedule.creatorUserId === selfId ||
    bot?.ownerUserId === selfId ||
    chatGroupAllows(access, "chat.schedules.manage")
  );
}

/**
 * The group's owner and admins confirm a waiting task, once it has a prompt to show and can
 * still run (an enabled task with no next time is a one-time task whose time passed; a webhook
 * task never has one).
 */
export function chatCanConfirmSchedule(
  schedule: Pick<ChatBotSchedule, "confirmedAt" | "prompt" | "enabled" | "nextAt"> &
    Partial<Pick<ChatBotSchedule, "schedule">>,
  access: ChatGroupAccess,
) {
  return (
    chatGroupAllows(access, "chat.schedules.confirm") &&
    chatScheduleIsPending(schedule) &&
    schedule.prompt != null &&
    schedule.prompt.trim().length > 0 &&
    !(
      schedule.enabled &&
      schedule.nextAt === null &&
      schedule.schedule !== CHAT_BOT_WEBHOOK_SCHEDULE
    )
  );
}

/** Other group members outside the caller's organization, for the add dialog's note. */
export function chatExternalCount(
  members: ReadonlyArray<{ readonly userId: string; readonly state: string }>,
  selfId: string | null,
  isExternal: (userId: string) => boolean | undefined,
): number {
  return members.filter(
    (member) =>
      member.state === "active" && member.userId !== selfId && isExternal(member.userId) === true,
  ).length;
}

// How a reply came about, read from the timeline: a reply answers its trigger (`replyToSeq`),
// which is a person's message, another AI's reply, or a scheduled task's system message.

export type ChatBotTriggerView =
  | { readonly kind: "user"; readonly userId: string; readonly username: string | null }
  | {
      readonly kind: "agent";
      readonly botId: string;
      readonly botName: string;
      /** The person whose message started the chain, when it is still in the timeline. */
      readonly root: { readonly userId: string; readonly username: string | null } | null;
    }
  | {
      readonly kind: "schedule";
      readonly scheduleName: string;
      readonly creator: { readonly userId: string; readonly username: string | null };
    };

export interface ChatBotRunView {
  readonly trigger: ChatBotTriggerView | null;
  /** 1 for a reply to a person or a schedule; null when the chain's start is not loaded. */
  readonly hop: number | null;
}

const botName = (bots: ReadonlyArray<ChatBot>, id: string) =>
  bots.find((bot) => bot.id === id)?.name ?? null;

/** Who or what woke a delivery or reply whose trigger is `triggerSeq`. */
export function chatBotRunView(
  triggerSeq: number | null,
  messages: ReadonlyMap<number, ChatMessage>,
  bots: ReadonlyArray<ChatBot>,
): ChatBotRunView {
  if (triggerSeq === null) return { trigger: null, hop: null };
  const trigger = messages.get(triggerSeq);
  if (trigger === undefined) return { trigger: null, hop: null };
  if (trigger.authorKind === "user") {
    return {
      trigger: { kind: "user", userId: trigger.authorId, username: trigger.authorUsername },
      hop: 1,
    };
  }
  if (trigger.authorKind === "system") {
    if (trigger.system?.type !== "schedule_fired") return { trigger: null, hop: null };
    return {
      trigger: {
        kind: "schedule",
        scheduleName: trigger.system.scheduleName ?? "",
        creator: trigger.system.actor,
      },
      hop: 1,
    };
  }
  // Another AI's reply: walk its own triggers back to the chain's start.
  let hop = 2;
  let current: ChatMessage | undefined = trigger;
  let root: { readonly userId: string; readonly username: string | null } | null = null;
  const seen = new Set<number>();
  while (current !== undefined && current.authorKind === "bot" && !seen.has(current.seq)) {
    seen.add(current.seq);
    const next: ChatMessage | undefined =
      current.replyToSeq === null ? undefined : messages.get(current.replyToSeq);
    if (next === undefined) {
      return {
        trigger: {
          kind: "agent",
          botId: trigger.authorId,
          botName: botName(bots, trigger.authorId) ?? trigger.authorUsername ?? "",
          root: null,
        },
        hop: null,
      };
    }
    if (next.authorKind === "user") root = { userId: next.authorId, username: next.authorUsername };
    else if (next.system?.type === "schedule_fired") root = next.system.actor;
    if (next.authorKind !== "bot") break;
    hop++;
    current = next;
  }
  return {
    trigger: {
      kind: "agent",
      botId: trigger.authorId,
      botName: botName(bots, trigger.authorId) ?? trigger.authorUsername ?? "",
      root,
    },
    hop,
  };
}

/**
 * An AI reply's run: what the relay recorded on it, else read from the timeline as
 * `chatBotRunView` does for replies from before the relay recorded runs.
 */
export function chatBotReplyRunView(
  reply: Pick<ChatMessage, "replyToSeq" | "botRun">,
  messages: ReadonlyMap<number, ChatMessage>,
  bots: ReadonlyArray<ChatBot>,
): ChatBotRunView {
  const run = reply.botRun;
  if (run === undefined) return chatBotRunView(reply.replyToSeq, messages, bots);
  const root =
    run.rootUserId === undefined
      ? null
      : { userId: run.rootUserId, username: run.rootUsername ?? null };
  const trigger = run.trigger;
  if (trigger === undefined) return { trigger: null, hop: run.hop };
  if (trigger.kind === "user") {
    return {
      trigger: { kind: "user", userId: trigger.userId, username: trigger.username },
      hop: run.hop,
    };
  }
  if (trigger.kind === "agent") {
    return {
      trigger: {
        kind: "agent",
        botId: trigger.botId,
        botName: botName(bots, trigger.botId) ?? trigger.botName,
        root,
      },
      hop: run.hop,
    };
  }
  return {
    trigger:
      root === null
        ? null
        : { kind: "schedule", scheduleName: trigger.scheduleName, creator: root },
    hop: run.hop,
  };
}

/**
 * How long an AI took: from when it started running to its reply, approval waits left out.
 * Replies from before the relay recorded runs are timed from their trigger.
 */
export function chatBotReplyDurationMs(
  reply: Pick<ChatMessage, "createdAt" | "replyToSeq" | "botRun">,
  messages: ReadonlyMap<number, ChatMessage>,
): number | null {
  const run = reply.botRun;
  if (run !== undefined) {
    if (run.startedAt === undefined) return null;
    const ms = Date.parse(run.finishedAt) - Date.parse(run.startedAt) - (run.waitedMs ?? 0);
    return Number.isFinite(ms) && ms >= 0 ? ms : null;
  }
  if (reply.replyToSeq === null) return null;
  const trigger = messages.get(reply.replyToSeq);
  if (trigger === undefined) return null;
  const ms = Date.parse(reply.createdAt) - Date.parse(trigger.createdAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** "38s", "2m 04s", "1h 05m": compact, like a stopwatch. */
export function chatFormatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** The chain an AI reply belongs to while its chain still has unfinished work it started. */
export function chatBotOpenChainOf(
  reply: Pick<ChatMessage, "seq">,
  deliveries: ReadonlyArray<ChatBotDeliverySummary>,
): string | null {
  return deliveries.find((delivery) => delivery.triggerSeq === reply.seq)?.chainId ?? null;
}

/**
 * Under a message whose AI request failed: that it failed, or that its retry runs. Not a
 * message: it comes from the group's deliveries, so it never reaches the timeline or a bot.
 */
export interface ChatBotFailureNotice {
  readonly delivery: ChatBotDeliverySummary;
  readonly botName: string;
  /** `retrying`: its retry is queued or running; that delivery is `delivery`. */
  readonly phase: "failed" | "retrying";
  /** Why, when the reader may know: whoever started it and the AI's owner. */
  readonly failure: ChatBotDeliveryFailure | undefined;
  /**
   * Whoever started it (not a scheduled task's) and the AI's owner, while the AI is active and
   * a scheduled one's task is still there.
   */
  readonly canRetry: boolean;
  /** The AI's owner opens the thread it ran in. */
  readonly canOpen: boolean;
}

/** Failure notes keyed by the message that woke the AI, oldest delivery first. */
export function chatBotFailureNotices(
  group: {
    readonly bots: ReadonlyArray<ChatBot>;
    readonly deliveries: ReadonlyArray<ChatBotDeliverySummary>;
    readonly failedDeliveries: ReadonlyArray<ChatBotDeliverySummary>;
    readonly schedules: ReadonlyArray<Pick<ChatBotSchedule, "id" | "botId">>;
  },
  selfId: string | null,
  /** An active member of a group that is not dissolved; nobody else retries. */
  member: boolean,
): ReadonlyMap<number, ReadonlyArray<ChatBotFailureNotice>> {
  const notices = new Map<number, Array<ChatBotFailureNotice>>();
  const add = (notice: ChatBotFailureNotice) => {
    const list = notices.get(notice.delivery.triggerSeq) ?? [];
    list.push(notice);
    notices.set(notice.delivery.triggerSeq, list);
  };
  const retries = group.deliveries.filter((delivery) => delivery.retryOf !== undefined);
  const sorted = [...group.failedDeliveries, ...retries].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  );
  for (const delivery of sorted) {
    const bot = group.bots.find((item) => item.id === delivery.botId);
    const owner = selfId !== null && bot?.ownerUserId === selfId;
    const scheduled = delivery.scheduleId !== undefined;
    const starter = selfId !== null && !scheduled && delivery.rootUserId === selfId;
    const failed = delivery.state === "failed";
    // A spent one-time task deletes itself once its run starts; running it again cannot work.
    const runnable =
      delivery.failure?.reason !== "task_gone" &&
      (!scheduled ||
        group.schedules.some(
          (schedule) => schedule.botId === delivery.botId && schedule.id === delivery.scheduleId,
        ));
    // A retry that started after the push of this failure: the retry speaks for both.
    if (
      failed &&
      retries.some(
        (retry) => retry.triggerSeq === delivery.triggerSeq && retry.botId === delivery.botId,
      )
    ) {
      continue;
    }
    add({
      delivery,
      botName: bot?.name ?? "AI",
      phase: failed ? "failed" : "retrying",
      failure: failed && (owner || starter) ? delivery.failure : undefined,
      canRetry:
        failed &&
        member &&
        runnable &&
        bot !== undefined &&
        chatBotTakesRequests(bot.status) &&
        (owner || starter),
      canOpen: failed && owner && bot.status !== "removed",
    });
  }
  return notices;
}

/**
 * Under a message whose AI request still waits while the AI reads `offline`: that its reply
 * comes later. Its starter sees that; the AI's owner sees how to bring it back instead; nobody
 * else gets a note. Derived from the group's deliveries, never a message.
 */
export interface ChatBotOfflineNotice {
  readonly bot: ChatBot;
  /** `owner`: the reader owns the AI and can start its environment again. */
  readonly kind: "starter" | "owner";
}

/** Offline notes keyed by the message that woke the AI, one per AI. */
export function chatBotOfflineNotices(
  group: {
    readonly bots: ReadonlyArray<ChatBot>;
    readonly deliveries: ReadonlyArray<ChatBotDeliverySummary>;
  },
  selfId: string | null,
): ReadonlyMap<number, ReadonlyArray<ChatBotOfflineNotice>> {
  const notices = new Map<number, Array<ChatBotOfflineNotice>>();
  if (selfId === null) return notices;
  for (const delivery of group.deliveries) {
    if (delivery.state !== "queued") continue;
    const bot = group.bots.find((item) => item.id === delivery.botId);
    if (bot === undefined || bot.status !== "offline") continue;
    const owner = bot.ownerUserId === selfId;
    const starter = delivery.scheduleId === undefined && delivery.rootUserId === selfId;
    if (!owner && !starter) continue;
    const list = notices.get(delivery.triggerSeq) ?? [];
    if (list.some((notice) => notice.bot.id === bot.id)) continue;
    list.push({ bot, kind: owner ? "owner" : "starter" });
    notices.set(delivery.triggerSeq, list);
  }
  return notices;
}

/** What an offline note says; `environmentLabel` names the owner's environment, when known. */
export function chatBotOfflineNoteText(
  notice: ChatBotOfflineNotice,
  environmentLabel: string | null,
  resolve: M = mSource,
): string {
  return notice.kind === "owner"
    ? chatBotCopy.offlineOwner(environmentLabel, resolve)
    : chatBotCopy.offlineStarter(notice.bot.name, resolve);
}

/**
 * What a failure note says: that the request failed, that its retry runs, or, while the retry
 * waits for an approval, whose approval, as the work row says it (`waiting`: Cancel, not Stop).
 */
export function chatBotFailureNoteText(
  notice: Pick<ChatBotFailureNotice, "phase" | "botName" | "delivery">,
  bot: Pick<ChatBot, "ownerUserId" | "ownerUsername"> | undefined,
  selfId: string | null,
  resolve: M = mSource,
): { readonly text: string; readonly waiting: boolean } {
  if (notice.phase === "failed") {
    return { text: chatBotCopy.failed(notice.botName, resolve), waiting: false };
  }
  if (notice.delivery.state !== "waiting_for_owner") {
    return { text: chatBotCopy.retrying(notice.botName, resolve), waiting: false };
  }
  const waitingText =
    bot !== undefined && bot.ownerUserId === selfId
      ? resolve(CHAT_BOT_COPY.waitingForYou)
      : chatBotCopy.waitingFor(bot?.ownerUsername ?? resolve(msg("Someone")), resolve);
  return { text: `${notice.botName} · ${waitingText}`, waiting: true };
}

/**
 * Unfinished AI work shown at the timeline's end. A retry shows under its trigger instead, so it
 * is left out here only while that trigger is in `shown` and not taken back; otherwise its note
 * is not drawn and this row is the only place to see and stop it.
 */
export function chatBotWorkDeliveries(
  deliveries: ReadonlyArray<ChatBotDeliverySummary>,
  shown: ReadonlyMap<number, Pick<ChatMessage, "recalled">>,
): ReadonlyArray<ChatBotDeliverySummary> {
  return deliveries.filter((delivery) => {
    if (delivery.retryOf === undefined) return true;
    const trigger = shown.get(delivery.triggerSeq);
    return trigger === undefined || trigger.recalled !== undefined;
  });
}

/**
 * Where the AI's owner reads a failed request: its side chat, or the AI's thread when it ran
 * there (`hasThread` says whether the side chat exists on the environment).
 */
export function chatBotDeliveryThreadOf(
  bot: Pick<ChatBot, "environmentId" | "threadId">,
  deliveryId: string,
  hasThread: (threadId: string) => boolean,
): { readonly environmentId: ChatBot["environmentId"]; readonly threadId: string } {
  const side = `${FWAI_CHAT_BOT_DELIVERY_THREAD_PREFIX}${deliveryId}`;
  return { environmentId: bot.environmentId, threadId: hasThread(side) ? side : bot.threadId };
}

/**
 * The AI's owner opens the side chat a reply came from: it lives on their environment, so nobody
 * else could open it.
 */
export function chatCanOpenReplySideChat(
  reply: Pick<ChatMessage, "botRun" | "recalled">,
  bot: Pick<ChatBot, "ownerUserId"> | undefined,
  selfId: string | null,
): boolean {
  return (
    reply.botRun !== undefined &&
    reply.recalled === undefined &&
    bot !== undefined &&
    selfId !== null &&
    bot.ownerUserId === selfId
  );
}

/** The AI's owner opens what its request waits on; nobody else can answer it. */
export function chatCanReviewApproval(
  delivery: Pick<ChatBotDeliverySummary, "state">,
  bot: Pick<ChatBot, "ownerUserId" | "status"> | undefined,
  selfId: string | null,
): boolean {
  return (
    delivery.state === "waiting_for_owner" &&
    bot !== undefined &&
    selfId !== null &&
    bot.ownerUserId === selfId &&
    bot.status !== "removed"
  );
}

/** `background`: its turns are over while work they started goes on; nothing spins for it. */
export type ChatBotDeliveryPhase = "queued" | "working" | "waiting" | "background";

export function chatBotDeliveryPhase(
  state: ChatBotDeliverySummary["state"],
  background?: ChatBotDeliverySummary["background"],
): ChatBotDeliveryPhase {
  if (state === "waiting_for_owner") return "waiting";
  if (state !== "running") return "queued";
  return background === undefined ? "working" : "background";
}

/** The status line of a request in the background: what its first task does, and how many more. */
export function chatBotBackgroundText(
  background: NonNullable<ChatBotDeliverySummary["background"]>,
  resolve: M = mSource,
): string {
  const note = background.note?.trim();
  if (note === undefined || note.length === 0) return resolve(CHAT_BOT_COPY.background);
  const more = (background.tasks ?? 1) - 1;
  return more > 0
    ? chatBotCopy.backgroundDoingMore(note, more, resolve)
    : chatBotCopy.backgroundDoing(note, resolve);
}

/** The live bindings of one thread, one per group it is the AI of (dobig/fwai_code#723). */
export function chatBotThreadBindings<
  T extends { readonly threadId: string; readonly status: string },
>(bots: ReadonlyArray<T>, threadId: string): ReadonlyArray<T> {
  return bots.filter(
    (bot) => bot.threadId === threadId && bot.status !== "removed" && bot.status !== "invalid",
  );
}

/** A bound thread's mark: its group's name, or how many groups when it serves several. */
export function chatBotThreadLabel(groups: ReadonlyArray<string>, resolve: M = mSource): string {
  return groups.length === 1
    ? chatBotCopy.groupAiOf(groups[0]!, resolve)
    : chatBotCopy.groupAiInCount(groups.length, resolve);
}

/** The status every binding shares, when it is not active: shown beside the mark. */
export function chatBotThreadStatus(
  bots: ReadonlyArray<{ readonly status: ChatBotStatus }>,
): ChatBotStatus | null {
  const status = bots[0]?.status;
  return status === undefined || status === "active" || bots.some((bot) => bot.status !== status)
    ? null
    : status;
}

/** The mark's tooltip, which names every group. */
export function chatBotThreadDetail(groups: ReadonlyArray<string>, resolve: M = mSource): string {
  return groups.length === 1
    ? chatBotCopy.groupAiOf(groups[0]!, resolve)
    : chatBotCopy.groupAiInGroups(groups.length, groups.join(", "), resolve);
}

/**
 * The threads already an AI in this group, which the add sheets leave out; a thread that is an AI
 * in other groups may join this one too (dobig/fwai_code#706).
 */
export function chatBotBoundThreadIds(
  bots: ReadonlyArray<{
    readonly conversationId: string;
    readonly threadId: string;
    readonly status: string;
  }>,
  conversationId: string,
): ReadonlySet<string> {
  return new Set(
    bots
      .filter((bot) => bot.conversationId === conversationId && bot.status !== "removed")
      .map((bot) => bot.threadId),
  );
}
