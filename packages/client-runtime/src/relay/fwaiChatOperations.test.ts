import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as RelayChatConversations from "./chatConversations.ts";
import * as FwaiClientSync from "./fwaiSync/clientSyncService.ts";
import {
  groupSummary,
  invitation,
  makeHarness,
  service,
  until,
} from "./testkit/chatConversations.ts";

// Chat's contact and group management on the clients' message channel: one key's operations go
// out in order, a lost reply is sent again under the same id, no network says so at once, no
// answer is "unknown", a refusal reads as the old endpoint's, and the old endpoints take over
// where the channel is not, never for an operation sent without an answer.

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 40 }));
const drained = Effect.gen(function* () {
  const sync = yield* FwaiClientSync.FwaiClientSync;
  for (let i = 0; i < 3; i++) {
    yield* settle;
    yield* sync.idle;
  }
});
const callsOf = (harness: Harness) => SubscriptionRef.get(harness.calls);
/** The channel's operation sends, by type and whether they close one. */
const opCalls = (calls: ReadonlyArray<string>) => calls.filter((call) => call.startsWith("op:"));
/** The ids of the operations the channel's requests carried, in order. */
const sentIds = (harness: Harness) =>
  Ref.get(harness.syncSent).pipe(Effect.map((all) => all.map((op) => op.id)));
const failureOf = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit)
    ? RelayChatConversations.chatFailure(
        exit.cause.reasons[0]?._tag === "Fail" ? exit.cause.reasons[0].error : undefined,
      )
    : "succeeded";

const withGroup = (input: Parameters<typeof makeHarness>[0] = { sync: "dev" }) =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(input);
    yield* Ref.set(harness.groups, [groupSummary("owner")]);
    return harness;
  });

describe("chat management on the message channel", () => {
  it.effect("made admin and straight back with the first reply lost: in order, each once", () =>
    Effect.gen(function* () {
      const harness = yield* withGroup();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        yield* Ref.set(harness.syncLoseAnswers, 1);
        const admin = yield* Effect.forkChild(chat.setMemberRole("g1", "usr_alice", "admin"));
        yield* settle;
        const member = yield* Effect.forkChild(chat.setMemberRole("g1", "usr_alice", "member"));
        yield* drained;
        // The relay ran the first and its reply was lost: the second waits for its answer.
        expect(yield* Ref.get(harness.roleChanges)).toEqual(["usr_alice:admin"]);
        expect(yield* sentIds(harness)).toHaveLength(1);

        yield* TestClock.adjust("2 seconds");
        yield* drained;
        expect(Exit.isSuccess(yield* Fiber.await(admin))).toBe(true);
        expect(Exit.isSuccess(yield* Fiber.await(member))).toBe(true);
        const sent = yield* sentIds(harness);
        // The first went out twice under one id, the second only after it had its answer.
        expect(sent).toHaveLength(3);
        expect(sent[1]).toBe(sent[0]);
        expect(sent[2]).not.toBe(sent[0]);
        expect(yield* Ref.get(harness.roleChanges)).toEqual([
          "usr_alice:admin",
          "usr_alice:member",
        ]);
        expect((yield* callsOf(harness)).filter((call) => call.startsWith("role:"))).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("leaving reads the group back in the same request", () =>
    Effect.gen(function* () {
      const harness = yield* withGroup();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        const before = (yield* Ref.get(harness.exchanges)).length;
        const left = yield* chat.leaveGroup("g1");
        expect(left.state).toBe("left");
        const exchanges = (yield* Ref.get(harness.exchanges)).slice(before);
        expect(exchanges).toHaveLength(1);
        expect(exchanges[0]!.request.have.map((item) => item.topic)).toContain(
          "chat.conversations",
        );
        const shown = (yield* SubscriptionRef.get(chat.conversations)).conversations;
        expect(shown.find((item) => item.id === "g1")?.state).toBe("left");
        expect((yield* callsOf(harness)).filter((call) => call.startsWith("leave:"))).toEqual([
          "leave:g1",
        ]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("without a network an operation is not sent and says so at once", () =>
    Effect.gen(function* () {
      const harness = yield* withGroup();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        yield* Ref.set(harness.online, false);
        const exit = yield* Effect.exit(chat.renameGroup("g1", "Renamed"));
        expect(failureOf(exit)).toBe("no_network");
        yield* drained;
        expect(opCalls(yield* callsOf(harness))).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("sent without an answer it is unknown, then closed under its id and never run", () =>
    Effect.gen(function* () {
      const harness = yield* withGroup();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        yield* Ref.set(harness.syncFailing, true);
        const leaving = yield* Effect.forkChild(chat.leaveGroup("g1"));
        yield* drained;
        yield* TestClock.adjust("61 seconds");
        yield* drained;
        expect(failureOf(yield* Fiber.await(leaving))).toBe("unknown");
        // The relay answers again: the operation is closed under its id, and nothing runs.
        yield* Ref.set(harness.syncFailing, false);
        yield* TestClock.adjust("2 minutes");
        yield* drained;
        const ops = opCalls(yield* callsOf(harness));
        expect(ops.at(-1)).toBe("op:chat.group.leave:close");
        expect((yield* callsOf(harness)).filter((call) => call.startsWith("leave:"))).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a refusal reads as the old endpoint's", () =>
    Effect.gen(function* () {
      const harness = yield* withGroup();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        yield* Ref.set(harness.syncRefusals, new Map([["chat.group.rename", "not_allowed"]]));
        expect(failureOf(yield* Effect.exit(chat.renameGroup("g1", "Renamed")))).toBe(
          "not_allowed",
        );
        yield* Ref.set(harness.syncRefusals, new Map([["chat.group.rename", "chat_not_found"]]));
        expect(failureOf(yield* Effect.exit(chat.renameGroup("g1", "Renamed")))).toBe("not_found");
        yield* Ref.set(
          harness.syncRefusals,
          new Map([["chat.invitation.decline", "invite_unavailable"]]),
        );
        expect(failureOf(yield* Effect.exit(chat.declineInvitation("i-1")))).toBe(
          "invite_unavailable",
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a block and an invitation read back every topic they change", () =>
    Effect.gen(function* () {
      const harness = yield* withGroup();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        const haveOf = <A, E>(operation: Effect.Effect<A, E>) =>
          Effect.gen(function* () {
            const before = (yield* Ref.get(harness.exchanges)).length;
            yield* Effect.exit(operation);
            const [exchange] = (yield* Ref.get(harness.exchanges)).slice(before);
            return exchange!.request.have.map((item) => item.topic);
          });
        // A block hides (and an unblock brings back) the invitations between the two.
        for (const blocking of [
          chat.block("usr_zeno"),
          chat.unblock("usr_zeno"),
          chat.blockContactRequest("r-1"),
        ]) {
          expect(yield* haveOf(blocking)).toEqual(
            expect.arrayContaining(["chat.contacts", "chat.conversations", "chat.invitations"]),
          );
        }
        // Inviting leaves an `invited` message in the group.
        expect(yield* haveOf(chat.inviteContacts("g1", ["usr_zeno"]))).toContain(
          "chat.conversations",
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a body the channel cannot take fails as the old endpoint's 400, unsent", () =>
    Effect.gen(function* () {
      const harness = yield* withGroup();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        for (const invalid of [
          chat.renameGroup("g1", "x".repeat(101)).pipe(Effect.asVoid),
          chat.renameGroup("g1", "   "),
          chat.inviteContacts("g1", []),
          chat.inviteContacts(
            "g1",
            Array.from({ length: 21 }, (_, index) => `usr_${index}`),
          ),
        ]) {
          const exit = yield* Effect.exit(invalid);
          expect(Exit.isFailure(exit) && exit.cause.reasons[0]?._tag).toBe("Fail");
          expect(failureOf(exit)).toBe("failed");
        }
        yield* drained;
        expect(opCalls(yield* callsOf(harness))).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("accepting an invitation answers with the group it joined", () =>
    Effect.gen(function* () {
      const harness = yield* withGroup();
      yield* Ref.set(harness.received, [invitation("i-1", "usr_me")]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        const joined = yield* chat.acceptInvitation("i-1");
        expect(joined.id).toBe("g-joined");
        expect((yield* SubscriptionRef.get(chat.invitations)).invitations).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});

describe("chat management where the channel is not", () => {
  it.effect.each([
    { name: "with the switch closed", sync: undefined, setUp: () => Effect.void },
    {
      name: "against a relay without the entry (404)",
      sync: "dev" as const,
      setUp: (harness: Harness) => Ref.set(harness.syncClosed, true),
    },
    {
      name: "for a type the relay lists unsupported",
      sync: "dev" as const,
      setUp: (harness: Harness) =>
        Ref.set(harness.syncUnsupportedTypes, new Set(["chat.group.role"])),
    },
  ])("uses the old endpoint $name", ({ sync, setUp }) =>
    Effect.gen(function* () {
      const harness = yield* withGroup(sync === undefined ? {} : { sync });
      yield* setUp(harness);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        const summary = yield* chat.setMemberRole("g1", "usr_alice", "admin");
        expect(summary.id).toBe("g1");
        expect((yield* callsOf(harness)).filter((call) => call.startsWith("role:"))).toEqual([
          "role:usr_alice:admin",
        ]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("sent without an answer and then a 404: unknown, not sent the old way", () =>
    Effect.gen(function* () {
      const harness = yield* withGroup();
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        yield* drained;
        yield* Ref.set(harness.syncFailing, true);
        const role = yield* Effect.forkChild(chat.setMemberRole("g1", "usr_alice", "admin"));
        yield* drained;
        yield* Ref.set(harness.syncFailing, false);
        yield* Ref.set(harness.syncClosed, true);
        yield* TestClock.adjust("2 seconds");
        yield* drained;
        expect(failureOf(yield* Fiber.await(role))).toBe("unknown");
        expect((yield* callsOf(harness)).filter((call) => call.startsWith("role:"))).toEqual([]);
        expect(yield* Ref.get(harness.roleChanges)).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});
