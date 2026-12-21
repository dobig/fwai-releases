// fwai: the conversations dev builds show in chat fixture mode. Made-up people only: this
// file is published with the client code. Times are relative to when the fixture starts.
import {
  CHAT_MESSAGE_PREVIEW_MAX_LENGTH,
  type ChatBot,
  type ChatBotDeliverySummary,
  type ChatBotRun,
  type ChatBotSchedule,
  type ChatConversationSummary,
  type ChatMention,
  type ChatMessage,
  type ChatMessageAttachment,
  type ChatParticipant,
  type ChatSystemEvent,
  DEFAULT_CHAT_BOT_POLICY,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export const FIXTURE_SELF_ID = "fixture-user-sam";
export const FIXTURE_SELF_NAME = "Sam Rivera";
const SELF = { userId: FIXTURE_SELF_ID, username: FIXTURE_SELF_NAME };
const ALICE = { userId: "fixture-user-alice", username: "Alice Chen" };
const BOB = { userId: "fixture-user-bob", username: "Bob Park" };

export const FIXTURE_GROUP_ID = "fixture-group-release";
export const FIXTURE_DM_ID = "fixture-dm-alice";
const DM_BOB_ID = "fixture-dm-bob";

const PLANNER = { id: "fixture-bot-planner", name: "Planner" };
const REVIEWER = { id: "fixture-bot-reviewer", name: "Reviewer" };
const DAILY = { id: "fixture-schedule-daily", name: "Daily build report" };
const WEEKLY = { id: "fixture-schedule-deps", name: "Dependency check" };

/** Small bundled PNGs, so images show without a relay or an upload. */
export const FIXTURE_IMAGES: Readonly<Record<string, string>> = {
  "fixture-file-chart":
    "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",
  "fixture-file-screenshot":
    "iVBORw0KGgoAAAANSUhEUgAAAWgAAADwCAIAAACixWkYAAADS0lEQVR42u3bsQ2CYBSFUXobZ2AW5mAXd6CmYQkcwFGMhYUVNS5A/kjyBOWdk9vSoHzdq+6Pp5nZqlVegZkJh5kJh5kJh5kJh5kJh5mZcJiZcJjZX4Xj1TTlLT419afyFp+qb215fjYz4RAOM+EQDjPhEA4zEw4zEw4zEw7hMBMO4TATDuEwM+EwM+EwM7cqZiYcZiYcZiYcZmbCYWbCYWbCYWbCYWaJwjEDrCQcgHAAwgEIByAcgHAACAcgHIBwAMIBCAeAcADCAQgHIByAcHykG0azY0wahMNMOITDTDiEw0w4hMNMOIRDOEw4EA4z4RAOM+EQDjPhEA4z4RAOAOEAhAMQDkA4AOEAhANAOADhAIQDEA5AOAA2CofLKDdgCIdwmHAgHCYcCIcJB8JhwoFwmHAgHMJhwoFwmHAgHCYcCIcJB1nCAQgHgHAAwgEIByAcgHAACAcgHIBwAMIBCAcgHFHO14vZlvMBC4eZcAiHmXAIh3CYcCAcJhwIhwkHwmEmHMJhJhzCIRwmHMIhHCYc7BYOQDgAhAMQDkA4AOEAhANAOADhAIQDEA5AOADhiNINo317/rIIhwkHwuHDFg6EQziEA4RDOEA4hAOEw4QD4TDhQDiEQzhAOIQDfiIcgHAACAcgHIBwAMIBCAeAcADCAQgHIByAcADCEcUFmrniEw7hMOFAOEw4EA4TDoTDTDiEw0w4hEM4TDgQDhMOhMOEA+Ew4SBLOADhABAOQDgA4QCEAxAOAOEAhAMQDkA4AOEAhCOKAy3XZQiHcAgHCIcJB8JhwoFwmHAgHCYcCIdwCAcIhwkHwmHCgXCYcJAlHIBwAAgHIByAcADCAQgHgHAAwgEIByAcgHAAwhHFnZi54hMO4TDhQDhMOBAOM+EQDjPhEA4z4RAO4TDhQDhMOBAOM+EQDjPhyBIOQDgAhAMQDkA4AOEAhANAOADhAIQDEA5AOADhiOKMyj0VwiEcwgHCIRwgHMIBwiEcIBzCAcIhHMIBwiEcIBzCAcIhHJAlHIBwAAgHIByAcADCAQgHgHAAwgEIByAcgHAAwgEgHIBwAMIBCAcgHADCAQgHIByAcADCASAcgHAAwgEIByAcAMIBCAcgHIBwAMfxBvt8y2O/vUaAAAAAAElFTkSuQmCC",
};

const CHART: ChatMessageAttachment = {
  id: "fixture-file-chart",
  kind: "image",
  name: "build-times.png",
  mimeType: "image/png",
  sizeBytes: 1739,
  width: 480,
  height: 300,
};
const SCREENSHOT: ChatMessageAttachment = {
  id: "fixture-file-screenshot",
  kind: "image",
  name: "release-notes.png",
  mimeType: "image/png",
  sizeBytes: 900,
  width: 360,
  height: 240,
};

const LONG_REPLY = `Here is what changed on \`release/1.4\` since Monday.

## Features
- **Chat search** now covers group AIs' replies, newest first.
- **Scheduled tasks** show who created them and when they run next.
- Settings gained a *Messages* section with push preview and language.

## Fixes
1. Reopening a conversation no longer flashes the oldest page.
2. Images sent from the phone keep their orientation.
3. A failed upload can be retried without picking the file again.

## Risky changes
The relay's retention sweep moved to a background queue. It is still in dry-run on every stage:

\`\`\`sh
T3CODE_FWAI_CHAT_RETENTION=dry-run
\`\`\`

## Still open
- Two flaky iOS snapshot tests (Alice is on them).
- The Android composer jumps when the keyboard opens with a draft.

I'd ship once the snapshot tests are green; nothing else blocks the release.`;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

interface Person {
  readonly userId: string;
  readonly username: string;
}

export interface ChatFixtureData {
  readonly summaries: ReadonlyArray<ChatConversationSummary>;
  readonly messages: ReadonlyMap<string, ReadonlyArray<ChatMessage>>;
  readonly bots: ReadonlyArray<ChatBot>;
  readonly schedules: ReadonlyArray<ChatBotSchedule>;
  readonly failedDeliveries: ReadonlyArray<ChatBotDeliverySummary>;
}

/** The fixture as of `nowMs`. */
export function chatFixtureData(nowMs: number): ChatFixtureData {
  const at = (daysAgo: number, minutesAgo = 0) =>
    DateTime.formatIso(DateTime.makeUnsafe(nowMs - daysAgo * DAY - minutesAgo * MINUTE));

  const group: Array<ChatMessage> = [];
  const add = (
    message: Omit<
      ChatMessage,
      "conversationId" | "seq" | "clientMessageId" | "mentions" | "replyToSeq"
    > &
      Partial<Pick<ChatMessage, "mentions" | "replyToSeq">>,
  ) => {
    const seq = group.length + 1;
    group.push({
      conversationId: FIXTURE_GROUP_ID,
      seq,
      clientMessageId: null,
      mentions: [],
      replyToSeq: null,
      ...message,
    });
    return seq;
  };
  const say = (
    person: Person,
    createdAt: string,
    body: string,
    extra: Partial<Pick<ChatMessage, "mentions" | "replyToSeq" | "attachments">> = {},
  ) =>
    add({
      authorKind: "user",
      authorId: person.userId,
      authorUsername: person.username,
      body,
      createdAt,
      ...extra,
    });
  const system = (actor: Person, createdAt: string, body: string, event: ChatSystemEvent) =>
    add({
      authorKind: "system",
      authorId: actor.userId,
      authorUsername: actor.username,
      body,
      createdAt,
      system: event,
    });
  const botSays = (
    bot: { readonly id: string; readonly name: string },
    createdAt: string,
    body: string,
    replyToSeq: number,
    run: ChatBotRun,
    mentions: ReadonlyArray<ChatMention> = [],
  ) =>
    add({
      authorKind: "bot",
      authorId: bot.id,
      authorUsername: bot.name,
      body,
      createdAt,
      replyToSeq,
      botRun: run,
      mentions,
    });
  let delivery = 0;
  const scheduleRun = (
    schedule: { readonly id: string; readonly name: string },
    bot: { readonly id: string; readonly name: string },
    creator: Person,
    daysAgo: number,
    minutesAgo: number,
    body: string,
  ) => {
    const fired = system(
      creator,
      at(daysAgo, minutesAgo),
      `Scheduled task "${schedule.name}" ran`,
      {
        type: "schedule_fired",
        actor: creator,
        bot,
        scheduleName: schedule.name,
      },
    );
    delivery += 1;
    return botSays(bot, at(daysAgo, minutesAgo - 2), body, fired, {
      deliveryId: `fixture-delivery-${delivery}`,
      hop: 1,
      trigger: { kind: "schedule", scheduleId: schedule.id, scheduleName: schedule.name },
      rootUserId: creator.userId,
      rootUsername: creator.username,
      startedAt: at(daysAgo, minutesAgo),
      finishedAt: at(daysAgo, minutesAgo - 2),
    });
  };

  system(SELF, at(4, 120), `${SELF.username} created the group`, {
    type: "created",
    actor: SELF,
    title: "Release crew",
  });
  system(ALICE, at(4, 118), `${ALICE.username} joined`, {
    type: "joined",
    actor: ALICE,
    via: "invitation",
  });
  system(BOB, at(4, 117), `${BOB.username} joined`, { type: "joined", actor: BOB, via: "link" });
  const plannerAdded = system(SELF, at(4, 110), `${SELF.username} added ${PLANNER.name}`, {
    type: "bot_added",
    actor: SELF,
    bot: PLANNER,
  });
  const reviewerAdded = system(ALICE, at(4, 100), `${ALICE.username} added ${REVIEWER.name}`, {
    type: "bot_added",
    actor: ALICE,
    bot: REVIEWER,
  });

  const firstRun = scheduleRun(
    DAILY,
    PLANNER,
    SELF,
    3,
    0,
    "**Build report**: 42 builds, 40 green, 2 failed (`ios-snapshot`, both flaky). Median build 6m 12s.",
  );
  say(
    ALICE,
    at(3, -20),
    "The two failures are the flaky iOS snapshot tests. I'll take them this week.",
    { replyToSeq: firstRun },
  );
  scheduleRun(
    DAILY,
    PLANNER,
    SELF,
    2,
    0,
    "**Build report**: 38 builds, all green. Median build 6m 03s.",
  );
  scheduleRun(
    WEEKLY,
    REVIEWER,
    ALICE,
    2,
    -60,
    "3 dependencies have updates: `effect` (patch), `vite` (minor), `expo-image` (patch). None are security fixes.",
  );
  scheduleRun(
    DAILY,
    PLANNER,
    SELF,
    1,
    0,
    "**Build report**: 51 builds, 50 green, 1 failed (`android-e2e`, timeout). Median build 6m 40s.",
  );
  say(ALICE, at(1, -360), "Build times this week, Saturday's spike is the cache reset.", {
    attachments: [CHART],
  });
  const recalledAt = at(1, -365);
  add({
    authorKind: "user",
    authorId: BOB.userId,
    authorUsername: BOB.username,
    body: "",
    createdAt: at(1, -364),
    recalled: { userId: BOB.userId, username: BOB.username, at: recalledAt },
    revision: 1,
  });
  scheduleRun(
    DAILY,
    PLANNER,
    SELF,
    0,
    300,
    "**Build report**: 47 builds, all green. Median build 5m 58s, the fastest this month.",
  );
  scheduleRun(WEEKLY, REVIEWER, ALICE, 0, 240, "No dependency updates since the last check.");
  const lastRead = say(
    BOB,
    at(0, 50),
    `@${PLANNER.name} can you summarize what changed on the release branch since Monday?`,
    { mentions: [{ kind: "bot", id: PLANNER.id }] },
  );
  delivery += 1;
  const longReply = botSays(PLANNER, at(0, 47), LONG_REPLY, lastRead, {
    deliveryId: `fixture-delivery-${delivery}`,
    hop: 1,
    trigger: { kind: "user", userId: BOB.userId, username: BOB.username },
    rootUserId: BOB.userId,
    rootUsername: BOB.username,
    startedAt: at(0, 50),
    finishedAt: at(0, 47),
  });
  const failedTrigger = say(
    SELF,
    at(0, 30),
    `@${REVIEWER.name} please review the release notes draft.`,
    { mentions: [{ kind: "bot", id: REVIEWER.id }] },
  );
  say(ALICE, at(0, 12), "Release notes look good on my side.", {
    attachments: [SCREENSHOT],
    replyToSeq: longReply,
  });

  const dmAlice: ReadonlyArray<ChatMessage> = [
    dm(
      FIXTURE_DM_ID,
      1,
      ALICE,
      at(2, 30),
      "Can you check the staging deploy when you have a minute?",
    ),
    dm(FIXTURE_DM_ID, 2, SELF, at(2, 10), "On it, it was the relay health check. Fixed now."),
    dm(FIXTURE_DM_ID, 3, ALICE, at(0, 20), "Thanks! Are we still on for the release sync at 4?"),
    dm(FIXTURE_DM_ID, 4, ALICE, at(0, 15), "I'll bring the checklist."),
  ];
  const dmBob: ReadonlyArray<ChatMessage> = [
    dm(DM_BOB_ID, 1, BOB, at(1, 200), "I pushed the Android keyboard fix to a branch."),
    dm(DM_BOB_ID, 2, SELF, at(1, 190), "Great, I'll try it on my phone tonight."),
  ];

  const members = (people: ReadonlyArray<readonly [Person, ChatParticipant["role"]]>) =>
    people.map(([person, role]) => ({ ...person, role, state: "active" as const }));
  const summary = (
    id: string,
    kind: ChatConversationSummary["kind"],
    title: string | null,
    people: ReadonlyArray<readonly [Person, ChatParticipant["role"]]>,
    messages: ReadonlyArray<ChatMessage>,
    lastReadSeq: number,
  ): ChatConversationSummary => {
    const last = messages.at(-1)!;
    return {
      id,
      kind,
      title,
      seq: last.seq,
      revision: 1,
      lastReadSeq,
      unreadCount: last.seq - lastReadSeq,
      lastMessage: chatFixturePreview(last),
      muted: false,
      state: "active",
      members: members(people),
      canSend: true,
      readonlyReason: null,
      updatedAt: last.createdAt,
    };
  };

  const environmentId = EnvironmentId.make("fixture-environment");
  const bot = (
    who: { readonly id: string; readonly name: string },
    owner: Person,
    createdSeq: number,
    instructions: string,
  ): ChatBot => ({
    id: who.id,
    conversationId: FIXTURE_GROUP_ID,
    name: who.name,
    ownerUserId: owner.userId,
    ownerUsername: owner.username,
    environmentId,
    threadId: ThreadId.make(`fixture-thread-${who.name.toLowerCase()}`),
    status: "active",
    pausedReason: null,
    policy: DEFAULT_CHAT_BOT_POLICY,
    createdSeq,
    lastReplySeq: null,
    createdAt: at(4, 110),
    instructions,
  });
  const schedule = (
    which: { readonly id: string; readonly name: string },
    botId: string,
    creator: Person,
    when: string,
    prompt: string,
  ): ChatBotSchedule => ({
    id: which.id,
    botId,
    creatorUserId: creator.userId,
    name: which.name,
    schedule: when,
    enabled: true,
    nextAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs + DAY / 2)),
    updatedAt: at(4, 90),
    prompt,
    confirmedAt: at(4, 90),
    confirmedBy: SELF.userId,
  });

  return {
    summaries: [
      summary(
        FIXTURE_GROUP_ID,
        "group",
        "Release crew",
        [
          [SELF, "owner"],
          [ALICE, "admin"],
          [BOB, "member"],
        ],
        group,
        lastRead,
      ),
      summary(
        FIXTURE_DM_ID,
        "dm",
        null,
        [
          [SELF, "member"],
          [ALICE, "member"],
        ],
        dmAlice,
        2,
      ),
      summary(
        DM_BOB_ID,
        "dm",
        null,
        [
          [SELF, "member"],
          [BOB, "member"],
        ],
        dmBob,
        2,
      ),
    ],
    messages: new Map([
      [FIXTURE_GROUP_ID, group],
      [FIXTURE_DM_ID, dmAlice],
      [DM_BOB_ID, dmBob],
    ]),
    bots: [
      {
        ...bot(PLANNER, SELF, plannerAdded, "Plans releases and posts the daily build report."),
        lastReplySeq: longReply,
      },
      bot(REVIEWER, ALICE, reviewerAdded, "Reviews pull requests and release notes."),
    ],
    schedules: [
      schedule(DAILY, PLANNER.id, SELF, "Every day at 09:00", "Post yesterday's build numbers."),
      schedule(WEEKLY, REVIEWER.id, ALICE, "Every Monday at 10:00", "List dependency updates."),
    ],
    failedDeliveries: [
      {
        id: "fixture-delivery-failed",
        botId: REVIEWER.id,
        chainId: "fixture-chain-failed",
        hop: 1,
        triggerSeq: failedTrigger,
        rootUserId: SELF.userId,
        state: "failed",
        createdAt: at(0, 30),
        updatedAt: at(0, 29),
        failure: { reason: "model_error", detail: "The provider's rate limit was reached." },
      },
    ],
  };
}

function dm(
  conversationId: string,
  seq: number,
  person: Person,
  createdAt: string,
  body: string,
): ChatMessage {
  return {
    conversationId,
    seq,
    authorKind: "user",
    authorId: person.userId,
    authorUsername: person.username,
    clientMessageId: null,
    body,
    mentions: [],
    replyToSeq: null,
    createdAt,
  };
}

/** A message as a conversation's list row shows it. */
export function chatFixturePreview(message: ChatMessage): ChatConversationSummary["lastMessage"] {
  return {
    seq: message.seq,
    authorKind: message.authorKind,
    authorId: message.authorId,
    authorUsername: message.authorUsername,
    text: message.body.slice(0, CHAT_MESSAGE_PREVIEW_MAX_LENGTH),
    createdAt: message.createdAt,
    ...(message.system === undefined ? {} : { system: message.system }),
    ...(message.recalled === undefined ? {} : { recalled: message.recalled }),
    ...(message.attachments === undefined || message.attachments.length === 0
      ? {}
      : {
          attachments: message.attachments.map((file) => ({ kind: file.kind, name: file.name })),
        }),
  };
}
