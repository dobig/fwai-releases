// fwai: the conversations dev builds show in chat fixture mode. Made-up people only: this
// file is published with the client code. Times are relative to when the fixture starts.
import {
  CHAT_MESSAGE_PREVIEW_MAX_LENGTH,
  type ChatBot,
  type ChatBotDeliverySummary,
  type ChatBotPermissionRequest,
  type ChatBotRun,
  type ChatBotSchedule,
  type ChatConversationSummary,
  type ChatInvitation,
  type ChatMention,
  type ChatMessage,
  type ChatMessageAttachment,
  type ChatParticipant,
  type ChatSystemEvent,
  DEFAULT_CHAT_BOT_POLICY,
  type RelayChatContactRequestsResponse,
  type RelayChatInvitationPreview,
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
export const FIXTURE_DM_BOB_ID = "fixture-dm-bob";
const DM_BOB_ID = FIXTURE_DM_BOB_ID;

const PLANNER = { id: "fixture-bot-planner", name: "Planner" };
const REVIEWER = { id: "fixture-bot-reviewer", name: "Reviewer" };
const DAILY = { id: "fixture-schedule-daily", name: "Daily build report" };
const WEEKLY = { id: "fixture-schedule-deps", name: "Dependency check" };
/** Runs on a webhook: each run reports a different merged pull request, at length. */
const MERGED = { id: "fixture-schedule-merged", name: "PR merged" };
/** Runs on a webhook too; its AI marked every report handled once the work was done. */
const LABELED = { id: "fixture-schedule-labeled", name: "Issue labeled" };
/**
 * The reader's own AI's webhook task that fired many times, every run in one side chat: "Side
 * chat" under an early run lands on its answer far up that side chat.
 */
const LABEL_EVENTS = { id: "fixture-schedule-label-events", name: "Label events (webhook)" };
/** The reader's own AI's one-time task, paused before its time and past it now. */
const LAUNCH_NOTE = { id: "fixture-schedule-launch-note", name: "Launch day announcement" };
/** The reader's own AI's long-named task with long reports, one resolved. */
const READINESS = {
  id: "fixture-schedule-readiness",
  name: "Weekly release readiness summary for the mobile, desktop and web apps",
};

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

/** Formulas wider than a phone, in a sentence and in a list, beside text with dollar signs. */
const MATH_REPLY =
  "下面是几种公式写法，宽的那几个在手机上应该能左右拖动。\n\n① 单独成段\n\n$$\nf(x) = a_0 + a_1 x + a_2 x^2 + a_3 x^3 + a_4 x^4 + a_5 x^5 + a_6 x^6 + a_7 x^7 + a_8 x^8 + a_9 x^9 + a_{10} x^{10} + R_{10}(x)\n$$\n\n② 很宽的分数\n\n$$\nP(A_i \\mid B) = \\frac{P(B \\mid A_i)\\,P(A_i)}{P(B \\mid A_1)\\,P(A_1) + P(B \\mid A_2)\\,P(A_2) + P(B \\mid A_3)\\,P(A_3) + P(B \\mid A_4)\\,P(A_4) + P(B \\mid A_5)\\,P(A_5)}\n$$\n\n③ 句子里\n\n展开后得到 $(a+b)^6 = a^6 + 6a^5b + 15a^4b^2 + 20a^3b^3 + 15a^2b^4 + 6ab^5 + b^6 + 0 \\cdot (a^7 + b^7 + c^7)$，这就是二项式定理的一个例子。短公式 $E = mc^2$ 留在句子里。\n\n④ 列表里\n\n1. 正弦的泰勒展开：\n\n   $$\\sin x = x - \\frac{x^3}{3!} + \\frac{x^5}{5!} - \\frac{x^7}{7!} + \\frac{x^9}{9!} - \\frac{x^{11}}{11!} + \\frac{x^{13}}{13!} - \\frac{x^{15}}{15!} + \\cdots$$\n2. 余弦：$\\cos x = 1 - \\frac{x^2}{2!} + \\frac{x^4}{4!} - \\frac{x^6}{6!} + \\frac{x^8}{8!} - \\frac{x^{10}}{10!} + \\frac{x^{12}}{12!} - \\cdots$\n3. 指数函数 $e^x$ 的展开留作练习。\n\n普通文字：午饭 $5 和 $10 两种，路径写作 $HOME/$PATH。\n";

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

/** What "Label events" posted for each labeled issue, oldest first. */
const FIXTURE_LABEL_EVENT_REPORTS: ReadonlyArray<string> = [
  "**Needs you: #861** Composer loses the draft when a pasted image fails. Labeled `bug` by Alice; I reproduced it on web and desktop, a fix is a one-line guard in the paste handler.",
  "**No action: #862** Labeled `question`: Bob asked whether scheduled tasks run while the laptop sleeps. I answered on the issue (they wait for it to wake) and linked the docs.",
  "**Needs you: #864** Labeled `release-blocker`: the Android build fails on the new signing step. The keystore path changed in CI; the PR needs your approval to touch the deploy script.",
  "**No action: #865** Labeled `duplicate` of #858. I closed it with a link and moved the two extra screenshots over.",
  "**Needs you: #868** Labeled `design`: the group info sheet clips long AI names on iPhone SE. Two layouts are in the issue; pick one and I'll implement it.",
  "**No action: #869** Labeled `docs`: the self-hosting guide still says Node 20. I opened #870 updating it to Node 24.",
  '**Needs you: #872** Labeled `security`: an expired pairing link still shows the environment name. The fix is ready in #873 but changes the error copy, so it needs your review.\n\n- Repro: open a pairing link after 15 minutes\n- Expected: a generic "link expired" page\n- Risk: low, the copy is shared with the CLI',
  "**No action: #875** Labeled `good first issue`: typo in the Settings → Messages footer. Left a pointer to the translation file.",
  "**Needs you: #879** Labeled `regression`: search no longer finds AI replies older than a week. It started with yesterday's index migration; rolling back is safe, rebuilding the index takes about 10 minutes.",
  "**Needs you: #881** Labeled `bug`: the side chat opens at its end instead of the reply you clicked. A fix is planned in #886.",
  "**No action: #883** Labeled `wontfix` by Bob: dark mode for the marketing site is out of scope this quarter. I added the reasoning to the issue and closed it.",
  "**Needs you: #884** Labeled `bug`: desktop notifications fire twice after a reconnect. The relay replays the last push on resume; deduplicating by message id fixes it, and the patch touches the notification service.",
  "**No action: #885** Labeled `question`: Alice asked how to export a thread as Markdown. I replied with the command palette entry and a screenshot.",
  "**Needs you: #887** Labeled `performance`: opening a group with 2,000 messages takes 3 seconds on Android. Most of it is Markdown parsing on the first render; caching parsed replies cuts it to 400 ms, but it costs about 8 MB of memory.",
];

/** What "PR merged" posted for each pull request, oldest first: long, as real reports are. */
const FIXTURE_MERGED_REPORTS: ReadonlyArray<string> = [
  `✅ Merged: #412 Retry failed uploads without picking the file again

**Author:** Bob Park · **Reviewers:** Alice Chen, Reviewer · **Base:** \`main\`

## What changed
A failed upload used to leave a grey tile with an error and no way back except removing the file and choosing it again. The tile now keeps the file it was given, so **Retry** sends the same bytes. On the phone the file stays in the app's temporary folder until the message is sent or the draft is cleared; on the desktop it stays in memory.

- The composer keeps failed files in the draft, so a restart still shows them.
- Retry backs off after the third attempt and says why the relay refused the file.
- Removing a failed file frees its temporary copy at once.

## Why
Support saw this weekly: people on trains lost a screenshot because the upload failed in a tunnel, and by the time they noticed, the original was gone from the clipboard.

## Testing
1. Unit tests for the draft store cover a failed file surviving a reload.
2. The upload test now fakes a 413 and a dropped connection, and checks both retry paths.
3. Checked by hand on iOS with the network link conditioner set to "Very bad network".

## Follow-ups
- The Android share sheet still copies the file twice; tracked separately.
- We should show the size limit before the upload starts, not after it fails.

Nothing in this change touches the relay or the stored message format, so it is safe to roll back on its own. If you still see a grey tile with no **Retry** after updating, send a screenshot to Bob.`,
  `
## ✅ Merged: #415 Faster cold start for the conversation list

**Author:** Alice Chen · **Reviewers:** Sam Rivera · **Base:** \`main\`

The list used to wait for every conversation's last page before drawing anything, so a phone with sixty groups showed a spinner for two to three seconds after launch. It now draws what the device already has, then fills in what changed since it last synced.

### Numbers
| Device | Before | After |
| --- | --- | --- |
| iPhone 13 | 2.4 s | 0.6 s |
| Pixel 7 | 3.1 s | 0.8 s |
| M1 desktop | 0.9 s | 0.2 s |

### How
- The local store keeps each conversation's summary next to its messages, so the list reads one table.
- Catch-up asks the relay for summaries newer than the last revision the device saw, in one request.
- Unread counts come from the summary, not from counting messages, which also fixes the count briefly showing zero after launch.

### Risk
The summary table is new on the device. A device that never wrote it falls back to the old path, so the first launch after updating is as slow as before and the second is fast. If the table is ever corrupt, the store drops it and rebuilds from messages.

### Testing
- New tests for the catch-up request with an empty, stale and current revision.
- Ran the long-history fixture (5,000 messages over 60 conversations) on both phones.

Follow-up: the same trick would help the thread list on the desktop, which has the same shape of problem. Alice will open an issue for it once the numbers above have held for a week in the beta.`,
  `**✅ Merged:** #418 Scheduled tasks can be paused from the group

**Author:** Sam Rivera · **Reviewers:** Alice Chen, Bob Park · **Base:** \`main\`

Owners and admins can now pause a group's scheduled task from the group's details instead of asking the AI's owner to do it in their own thread. A paused task keeps its schedule and prompt; resuming it picks up at the next time it would have run, and it never runs the times it missed while paused.

## Who can do what
1. The task's creator and the AI's owner can pause, resume and delete it.
2. Group owners and admins can pause and resume any task in the group, but not change its prompt.
3. Members see that a task is paused, and by whom, but cannot change it.

## What you will notice
- The task row in the group's details shows **Paused** and a resume button.
- The AI's owner gets one push when someone else pauses their task, not one per skipped run.
- A webhook task that is paused answers its webhook with 409, so the sender can tell it was not run.

## Implementation notes
The relay stores the pause with the task and checks it when the schedule fires, so a pause takes effect even when the AI's environment is offline. The environment mirrors the flag so its own task list matches.

## Testing
- Relay tests cover each role pausing, resuming and being refused.
- A test fires a paused task's schedule and checks nothing is delivered.
- Checked by hand in a three-person group on staging with two AIs.

Docs for group AIs are updated with a short section on pausing.`,
  `✅ Merged: #421 Fix: Android composer jumps when the keyboard opens with a draft

**Author:** Bob Park · **Reviewers:** Sam Rivera · **Base:** \`main\`

Opening a conversation that had a saved draft on Android made the composer jump up by its own height and then settle, about half a second later, which looked like the screen was shaking. On some phones the last message ended up hidden behind the composer until you scrolled.

## Cause
The composer measured its height before the draft's text was laid out, reported the short height to the list, and then reported the real one a frame later. The list adjusted its bottom inset twice, and the keyboard animation ran on top of both changes.

## Fix
- The composer now lays out the draft before it reports its first height.
- The list ignores inset changes while the keyboard is animating, and applies the last one when it settles.
- Removed a workaround from last spring that delayed focusing the composer by 300 ms, which made the jump worse.

## Testing
1. Reproduced on a Pixel 6 and a Galaxy S22 with a three-line draft; both are smooth now.
2. Checked iOS is unchanged: it never had the problem, and the code path there is the same as before.
3. Added a test for the composer's first reported height with a draft.

## Not fixed here
- Very long drafts (more than ten lines) still scroll the composer itself on open, which is expected.
- The emoji keyboard on Samsung phones reports a wrong height; that is a platform bug with an open report.

Thanks to everyone who sent screen recordings; they made this much quicker to find.`,
  `✅ Merged: #424 Search covers group AI replies, newest first

**Author:** Alice Chen · **Reviewers:** Bob Park, Reviewer · **Base:** \`main\`

Chat search used to look only at what people wrote, so asking "when did the build report last mention android-e2e" found nothing. Search now covers AI replies in groups as well, ranks newer messages first, and shows which AI wrote each hit.

## What changed
- The relay indexes AI replies the same way it indexes people's messages, including their attachments' file names.
- Results show the AI's avatar and name, and a **Scheduled** chip when a scheduled task wrote it.
- Jumping to a hit inside a scheduled task's card opens that run.
- Results are grouped by conversation when you search from the list, and flat when you search inside a conversation.

## Index size
AI replies are longer than people's messages: on staging the index grew by 38%, from 2.1 GB to 2.9 GB. Queries stay under 40 ms at the 99th percentile. Retention still removes old messages from the index on the same schedule as the messages themselves.

## Testing
1. Relay tests search a fixture group with people's messages, AI replies and recalled replies (which never match).
2. Web and mobile tests jump to a hit in a scheduled task's card.
3. Ran the staging reindex twice to check it can resume after being stopped.

## Rollout
The index backfills in the background, oldest conversations last. Until it finishes, search falls back to people's messages for conversations it has not reached, so nothing gets worse while it runs.`,
  `✅ Merged: #427 Release notes are generated from merged pull requests

**Author:** Sam Rivera · **Reviewers:** Alice Chen · **Base:** \`release/1.4\`

Release notes no longer start from a blank page. When a release branch is cut, the release script collects the pull requests merged since the last release, groups them by label, and writes a draft into the release's description for a person to edit.

## How it groups
- \`feat\` pull requests go under **New**, \`fix\` under **Fixed**, and \`perf\` under **Faster**.
- Anything labelled \`internal\` is left out; dependency bumps are counted in one line at the end.
- Each line uses the pull request's title, with its number linked, and the author's name.

## What it does not do
1. It never publishes the notes on its own; the draft waits for a person.
2. It does not rewrite titles, so a vague title makes a vague line. Reviewers should ask for a clear title before merging.
3. It does not include pull requests merged directly into the release branch after it was cut; those are added by hand, as now.

## Example
The 1.4 draft came out with 14 lines under New, 22 under Fixed and 3 under Faster, plus "31 dependency updates". Editing it into the final notes took about ten minutes instead of the usual hour.

## Testing
- Unit tests for the grouping, including a pull request with two labels (the first one wins).
- Ran the script against the 1.3 and 1.4 branches and compared the drafts with the notes we wrote by hand.

Next: post the draft to the release crew group so everyone can comment before it goes out.`,
];

/** What "Issue labeled" posted, each since resolved: short, as the report prompts ask. */
const FIXTURE_LABELED_REPORTS: ReadonlyArray<string> = [
  `🆕 New task #721: Group AI can mark its own reports resolved

**Labels:** agent:todo, chat · **Opened by:** Alice Chen
Scheduled report cards keep every run, so finished work crowds out what is still open. The AI should mark its own reports handled; they leave the card and stay in its history.
Plan confirmed; the implementer starts once #719 merges.`,
  `🙋 Needs you #722: Relay migration for chat message marks

**Labels:** needs-human, relay · **PR:** #730
The PR adds a column to \`relay_chat_messages\` and rebuilds one index, which is a protected path. Review the migration and approve the merge when it looks right.`,
];

/** What the readiness task posted: long, with a table and a checklist. */
const FIXTURE_READINESS_REPORTS: ReadonlyArray<string> = [
  `📦 **Release readiness, week 50**: 1.4.0 is ready to ship to staging.

| Surface | Build | Tests | Blockers |
| --- | --- | --- | --- |
| Web | ✅ green | 1,284 passed | none |
| Desktop | ✅ green | 312 passed | none |
| iOS | ⚠️ green, 1 flaky | 418 passed, 1 retried | none |
| Android | ✅ green | 402 passed | none |

**What changed since last week**
- Group AIs can now pause their own scheduled tasks from the group details.
- Search results open the exact run of a scheduled task, even when its card no longer lists it.
- The relay keeps bot replies in order when two AIs answer the same message.

**Checklist**
- [x] Changelog drafted and reviewed by Alice
- [x] Staging relay migrated and smoke-tested
- [x] OTA runtime unchanged on iOS (fingerprint matches 1.3.2)
- [ ] App Store screenshots refreshed for the new chat layout

**Risks**
The flaky iOS snapshot test (\`ChatTimelineSnapshot\`) retried once on Tuesday. It is a known timing issue in the simulator and does not affect the build itself. Bob is taking it this sprint.

Next: promote to staging on Monday morning, then to production on Wednesday if nothing new comes up.`,
  `📦 **Release readiness, week 51**: 1.4.1 has one open blocker.

| Surface | Build | Tests | Blockers |
| --- | --- | --- | --- |
| Web | ✅ green | 1,291 passed | none |
| Desktop | ❌ red | 309 passed, 3 failed | notarization |
| iOS | ✅ green | 421 passed | none |
| Android | ✅ green | 405 passed | none |

**Blocker: desktop notarization**
The macOS build fails at notarization since Thursday: Apple rejects the helper binary because it is signed without the hardened runtime flag. The signing script passes \`--options runtime\` to the app bundle but not to the nested helper. Fix is in review (#742) and needs one more approval.

**What changed since last week**
- Messages can be recalled for two minutes after sending, on every client.
- Group invitations show who invited you and which organization the group belongs to.
- Reconnecting after sleep catches up missed messages without reloading the whole conversation.

**Checklist**
- [x] Changelog drafted
- [ ] Desktop build green
- [ ] Staging promoted
- [ ] Release notes posted to the group

Next: once #742 merges, rebuild desktop and rerun the release checks. If it is not merged by Tuesday, we ship 1.4.1 for web and mobile only and follow with desktop.`,
];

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
  /** Requests still open: Planner waits for its owner's approval (`fwaiConfirmCardFixture.ts`). */
  readonly deliveries: ReadonlyArray<ChatBotDeliverySummary>;
  /** The AIs' permission cards: Planner's for Sam to answer, Reviewer's that waits on Alice. */
  readonly permissionRequests: ReadonlyArray<ChatBotPermissionRequest>;
  /** People asking Sam to be contacts, and the one Sam asked. */
  readonly contactRequests: RelayChatContactRequestsResponse;
  /** A group Alice invited Sam to, as its preview shows it. */
  readonly invitations: ReadonlyArray<RelayChatInvitationPreview>;
  /**
   * Sam's messages to Bob written offline and kept on the device: one that left without an
   * answer, one that never left, and one past its day.
   */
  readonly unsent: ReadonlyMap<string, ReadonlyArray<ChatFixtureUnsent>>;
}

export interface ChatFixtureUnsent {
  readonly clientMessageId: string;
  readonly body: string;
  readonly createdAt: string;
  readonly status: "waiting" | "failed";
  readonly maybeSent: boolean;
}

/** The request Planner holds open, waiting for Sam (its owner) to approve two of its calls. */
export const FIXTURE_WAITING_DELIVERY_ID = "fixture-delivery-waiting";
/** Bob's request that failed and that he retried: the retry now waits for Sam's approval. */
export const FIXTURE_RETRY_DELIVERY_ID = "fixture-delivery-retry-waiting";
export const FIXTURE_RETRY_REQUEST = `@Planner the 2.4 changelog draft still has no migration notes. Take them from the "DB migrations" thread and add a section at the end, in the same format as 2.3.`;
/** Bob's request Planner could not do without asking Sam for more permissions. */
const FIXTURE_PERMISSION_DELIVERY_ID = "fixture-delivery-permission";
const FIXTURE_PERMISSION_REQUEST = `@Planner the sidebar is full of the 2.3 release threads. Read through them, keep anything still open in the "2.4 follow-ups" thread, and delete the rest so only 2.4 work shows.`;
const FIXTURE_PERMISSION_REPLY = `I can't read or delete threads outside this one with what I'm allowed in this group, so I asked Sam for permission. I'll carry on as soon as they answer.`;
const FIXTURE_PERMISSION_REASON = `Bob asked me to clean up the 2.3 release threads: I need to read them to move what is still open into "2.4 follow-ups", then delete the 14 finished ones. I'll only touch threads whose title starts with "2.3".`;
export const FIXTURE_WAITING_REQUEST = `@Planner before the 10:00 sync, pull last night's staging build numbers from the release dashboard and compare them with what the "Release notes 2.4" thread says shipped. The dashboard login is saved in your vault as STAGING_DASHBOARD_TOKEN.`;

/** Bob's request Reviewer answered with progress; its e2e run goes on in the background. */
export const FIXTURE_BACKGROUND_DELIVERY_ID = "fixture-delivery-background";
const FIXTURE_BACKGROUND_REQUEST = `@Reviewer the Android e2e suite keeps timing out on the shared runners. Grab a G4 runner, run the full suite on the release branch there, and tell us which tests still fail.`;
const FIXTURE_BACKGROUND_PROGRESS = `Started. All shared runners are busy, so I queued a reservation for a G4 runner (position 3 in the queue, usually 10–20 minutes) and set the suite to start on it as soon as it is ours.

While it waits I checked last night's runs: the timeouts are all in \`CheckoutFlowTest\` and \`OfflineSyncTest\`, both waiting on the emulator's network to come up. If they pass on the G4, the shared runners' emulator image is the problem, not the tests.

I'll post the results here when the run finishes, or an update if the runner is still not free.`;

/** Where your own AI (Planner) lives: a real thread here shows its model, else a made-up one. */
export interface ChatFixtureOwnBotThread {
  readonly environmentId: string;
  readonly threadId: string;
}

/** The delivery of your AI's failed request, as a dev side chat seeded for it names it. */
const FIXTURE_OWN_FAILED_DELIVERY_ID = "fixture-delivery-planner-failed";

/** The delivery of the `index`th "Label events" run, as a dev side chat seeded for it names it. */
const fixtureLabelEventDeliveryId = (index: number) => `fixture-delivery-label-${index + 1}`;

/** The fixture as of `nowMs`. */
export function chatFixtureData(
  nowMs: number,
  ownBotThread?: ChatFixtureOwnBotThread,
): ChatFixtureData {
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
  /** Its AI marked the run handled later, as `fwai_chat_resolve` does. */
  const resolved = (seq: number, resolvedAt: string) => {
    group[seq - 1] = { ...group[seq - 1]!, botResolved: { at: resolvedAt }, revision: 1 };
    return seq;
  };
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
  // A webhook that fired all morning: more runs than a side chat's first page, one side chat.
  FIXTURE_LABEL_EVENT_REPORTS.forEach((report, index) => {
    const minutesAgo = -25 - index * 6;
    const fired = system(SELF, at(3, minutesAgo), `Scheduled task "${LABEL_EVENTS.name}" ran`, {
      type: "schedule_fired",
      actor: SELF,
      bot: PLANNER,
      scheduleName: LABEL_EVENTS.name,
    });
    botSays(PLANNER, at(3, minutesAgo - 2), report, fired, {
      deliveryId: fixtureLabelEventDeliveryId(index),
      hop: 1,
      trigger: { kind: "schedule", scheduleId: LABEL_EVENTS.id, scheduleName: LABEL_EVENTS.name },
      rootUserId: SELF.userId,
      rootUsername: SELF.username,
      startedAt: at(3, minutesAgo),
      finishedAt: at(3, minutesAgo - 2),
    });
  });
  // Your own AI's request that failed: its "Open" lands on the request in the side chat.
  const ownFailedTrigger = say(
    SELF,
    at(3, -110),
    `@${PLANNER.name} which of this morning's labeled issues block the release?`,
    { mentions: [{ kind: "bot", id: PLANNER.id }] },
  );
  const merged = (index: number, daysAgo: number, minutesAgo: number) =>
    scheduleRun(MERGED, REVIEWER, ALICE, daysAgo, minutesAgo, FIXTURE_MERGED_REPORTS[index]!);
  resolved(merged(0, 3, -90), at(1, 0));
  resolved(merged(1, 3, -240), at(1, 0));
  resolved(scheduleRun(LABELED, REVIEWER, ALICE, 3, -250, FIXTURE_LABELED_REPORTS[0]!), at(2, 0));
  scheduleRun(
    DAILY,
    PLANNER,
    SELF,
    2,
    0,
    "**Build report**: 38 builds, all green. Median build 6m 03s.",
  );
  const answeredMerge = merged(2, 2, -30);
  say(
    BOB,
    at(2, -45),
    "Pausing from the group is great. Does a paused webhook task tell the sender?",
    {
      replyToSeq: answeredMerge,
    },
  );
  say(ALICE, at(2, -50), "Yes, it answers 409, it's in the notes above.");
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
  resolved(merged(3, 1, -120), at(0, 100));
  resolved(scheduleRun(LABELED, REVIEWER, ALICE, 1, -150, FIXTURE_LABELED_REPORTS[1]!), at(0, 100));
  resolved(
    scheduleRun(READINESS, PLANNER, SELF, 1, -300, FIXTURE_READINESS_REPORTS[0]!),
    at(0, 100),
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
  scheduleRun(READINESS, PLANNER, SELF, 0, 230, FIXTURE_READINESS_REPORTS[1]!);
  // A run that never replied: only its note says it ran.
  system(SELF, at(0, 215), `Scheduled task "${DAILY.name}" ran`, {
    type: "schedule_fired",
    actor: SELF,
    bot: PLANNER,
    scheduleName: DAILY.name,
  });
  merged(4, 0, 200);
  merged(5, 0, 90);
  const mathTrigger = say(ALICE, at(0, 60), `@${PLANNER.name} show me some wide formulas`, {
    mentions: [{ kind: "bot", id: PLANNER.id }],
  });
  delivery += 1;
  botSays(PLANNER, at(0, 58), MATH_REPLY, mathTrigger, {
    deliveryId: `fixture-delivery-${delivery}`,
    hop: 1,
    trigger: { kind: "user", userId: ALICE.userId, username: ALICE.username },
    rootUserId: ALICE.userId,
    rootUsername: ALICE.username,
    startedAt: at(0, 60),
    finishedAt: at(0, 58),
  });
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
  const retryTrigger = say(BOB, at(0, 20), FIXTURE_RETRY_REQUEST, {
    mentions: [{ kind: "bot", id: PLANNER.id }],
  });
  say(ALICE, at(0, 12), "Release notes look good on my side.", {
    attachments: [SCREENSHOT],
    replyToSeq: longReply,
  });
  const backgroundTrigger = say(BOB, at(0, 11), FIXTURE_BACKGROUND_REQUEST, {
    mentions: [{ kind: "bot", id: REVIEWER.id }],
  });
  const backgroundReply = botSays(
    REVIEWER,
    at(0, 8),
    FIXTURE_BACKGROUND_PROGRESS,
    backgroundTrigger,
    {
      deliveryId: FIXTURE_BACKGROUND_DELIVERY_ID,
      hop: 1,
      trigger: { kind: "user", userId: BOB.userId, username: BOB.username },
      rootUserId: BOB.userId,
      rootUsername: BOB.username,
      startedAt: at(0, 11),
      finishedAt: at(0, 8),
    },
  );
  const permissionTrigger = say(BOB, at(0, 10), FIXTURE_PERMISSION_REQUEST, {
    mentions: [{ kind: "bot", id: PLANNER.id }],
  });
  const permissionReply = botSays(PLANNER, at(0, 9), FIXTURE_PERMISSION_REPLY, permissionTrigger, {
    deliveryId: FIXTURE_PERMISSION_DELIVERY_ID,
    hop: 1,
    trigger: { kind: "user", userId: BOB.userId, username: BOB.username },
    rootUserId: BOB.userId,
    rootUsername: BOB.username,
    startedAt: at(0, 10),
    finishedAt: at(0, 9),
  });
  const waitingTrigger = say(ALICE, at(0, 6), FIXTURE_WAITING_REQUEST, {
    mentions: [{ kind: "bot", id: PLANNER.id }],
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

  const designReview: ChatInvitation = {
    id: "fixture-invitation-design",
    conversationId: "fixture-group-design",
    title: "Design review",
    inviterUserId: ALICE.userId,
    inviterUsername: ALICE.username,
    inviteeUserId: SELF.userId,
    inviteeUsername: SELF.username,
    memberCount: 4,
    hasExternalMembers: false,
    botCount: 0,
    createdAt: at(0, 20),
    expiresAt: at(-7),
  };

  const unsent: ReadonlyArray<ChatFixtureUnsent> = [
    {
      clientMessageId: "fixture-unsent-apk",
      body: "No rush on the APK, I can wait until tomorrow morning. Was the build from your branch signed with the release key?",
      createdAt: at(1, 30),
      status: "failed",
      maybeSent: true,
    },
    {
      clientMessageId: "fixture-unsent-logs",
      body: "Tried it on the train: the keyboard no longer covers the composer, but the send button jumps when the suggestion bar opens. I put the screen recording and logs in the shared drive.",
      createdAt: at(0, 12),
      status: "waiting",
      maybeSent: true,
    },
    {
      clientMessageId: "fixture-unsent-tomorrow",
      body: "Let's look at it together tomorrow after standup?",
      createdAt: at(0, 11),
      status: "waiting",
      maybeSent: false,
    },
  ];

  return {
    invitations: [
      {
        invitation: designReview,
        members: [
          { ...ALICE, role: "owner", external: false },
          { ...BOB, role: "admin", external: false },
          { userId: "fixture-user-mira", username: "Mira Santos", role: "member", external: false },
          {
            userId: "fixture-user-theo",
            username: "Theo Lindqvist",
            role: "member",
            external: false,
          },
        ],
        bots: [],
      },
    ],
    // People outside the organization asking to be contacts, and one Sam asked.
    contactRequests: {
      incoming: [
        {
          id: "fixture-request-dana",
          direction: "incoming",
          userId: "fixture-user-dana",
          username: "Dana Whitfield",
          createdAt: at(0, 45),
        },
        {
          id: "fixture-request-ken",
          direction: "incoming",
          userId: "fixture-user-ken",
          username: "Ken Okafor",
          createdAt: at(1, 30),
        },
      ],
      outgoing: [
        {
          id: "fixture-request-lena",
          direction: "outgoing",
          userId: "fixture-user-lena",
          username: "Lena Fischer",
          createdAt: at(2, 15),
        },
      ],
    },
    unsent: new Map([[DM_BOB_ID, unsent]]),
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
        ...(ownBotThread === undefined
          ? {}
          : {
              environmentId: EnvironmentId.make(ownBotThread.environmentId),
              threadId: ThreadId.make(ownBotThread.threadId),
            }),
      },
      bot(REVIEWER, ALICE, reviewerAdded, "Reviews pull requests and release notes."),
    ],
    schedules: [
      schedule(DAILY, PLANNER.id, SELF, "Every day at 09:00", "Post yesterday's build numbers."),
      schedule(
        LABEL_EVENTS,
        PLANNER.id,
        SELF,
        "On a webhook",
        "When an issue is labeled, say whether it needs me and why.",
      ),
      schedule(WEEKLY, REVIEWER.id, ALICE, "Every Monday at 10:00", "List dependency updates."),
      schedule(
        READINESS,
        PLANNER.id,
        SELF,
        "Every Friday at 16:00",
        "Summarize whether each app is ready to release.",
      ),
      {
        ...schedule(
          LAUNCH_NOTE,
          PLANNER.id,
          SELF,
          `once at ${at(1, 120)}`,
          "Post the launch announcement with the release notes link.",
        ),
        enabled: false,
        nextAt: null,
      },
    ],
    failedDeliveries: [
      {
        id: FIXTURE_OWN_FAILED_DELIVERY_ID,
        botId: PLANNER.id,
        chainId: "fixture-chain-planner-failed",
        hop: 1,
        triggerSeq: ownFailedTrigger,
        rootUserId: SELF.userId,
        state: "failed",
        createdAt: at(3, -110),
        updatedAt: at(3, -111),
        failure: { reason: "model_error", detail: "The provider's rate limit was reached." },
      },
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
    deliveries: [
      {
        id: FIXTURE_BACKGROUND_DELIVERY_ID,
        botId: REVIEWER.id,
        chainId: "fixture-chain-background",
        hop: 1,
        triggerSeq: backgroundTrigger,
        rootUserId: BOB.userId,
        state: "running",
        createdAt: at(0, 11),
        updatedAt: at(0, 8),
        background: {
          since: at(0, 8),
          note: "Reserve a G4 runner and run the Android e2e suite on it",
          tasks: 2,
        },
      },
      {
        id: FIXTURE_WAITING_DELIVERY_ID,
        botId: PLANNER.id,
        chainId: "fixture-chain-waiting",
        hop: 1,
        triggerSeq: waitingTrigger,
        rootUserId: ALICE.userId,
        state: "waiting_for_owner",
        createdAt: at(0, 6),
        updatedAt: at(0, 5),
      },
      {
        id: FIXTURE_RETRY_DELIVERY_ID,
        botId: PLANNER.id,
        chainId: "fixture-chain-retry",
        hop: 1,
        triggerSeq: retryTrigger,
        rootUserId: BOB.userId,
        state: "waiting_for_owner",
        createdAt: at(0, 16),
        updatedAt: at(0, 15),
        retryOf: "fixture-delivery-retried",
      },
    ],
    permissionRequests: [
      {
        id: "fixture-permission-planner",
        botId: PLANNER.id,
        conversationId: FIXTURE_GROUP_ID,
        conversationTitle: "Release crew",
        state: "pending",
        requesters: [
          {
            deliveryId: FIXTURE_PERMISSION_DELIVERY_ID,
            rootUserId: BOB.userId,
            rootUsername: BOB.username,
            triggerSeq: permissionTrigger,
            replySeq: permissionReply,
            excerpt: FIXTURE_PERMISSION_REQUEST,
          },
        ],
        items: [
          { permission: "fwai.threads.read", resource: "fwai_code_thread_list" },
          { permission: "fwai.threads.delete", resource: "fwai_code_thread_delete" },
        ],
        reason: FIXTURE_PERMISSION_REASON,
        createdAt: at(0, 9),
        expiresAt: at(-1),
        decidedAt: null,
      },
      {
        id: "fixture-permission-reviewer",
        botId: REVIEWER.id,
        conversationId: FIXTURE_GROUP_ID,
        state: "pending",
        requesters: [
          {
            deliveryId: FIXTURE_BACKGROUND_DELIVERY_ID,
            rootUserId: BOB.userId,
            rootUsername: BOB.username,
            triggerSeq: backgroundTrigger,
            replySeq: backgroundReply,
          },
        ],
        createdAt: at(0, 8),
        expiresAt: at(-1),
        decidedAt: null,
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
