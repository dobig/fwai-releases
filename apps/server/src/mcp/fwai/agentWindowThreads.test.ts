// What the window's calls may record of the threads it looks after, and from where.
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  type AgentOpenedThread,
  newOpenedThread,
  withOpenedThread,
} from "../../personalAgent/agentOpenedThreads.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";
import {
  checkApproveForUser,
  checkTaskGrant,
  recordOpenedThread,
  windowSettingsOf,
} from "./agentWindowThreads.ts";
import type { FwaiCallerRun } from "./callerRun.ts";

const WINDOW = ThreadId.make("personal-agent-7d3c1a2e-58a1-4f8e-9c2b-1f0e6a9b4d21");
const OPENED = ThreadId.make("opened");
const at = (minute: number) => DateTime.makeUnsafe(minute * 60_000);
/** What the user wrote, by default in the window's run at minute 5. */
const said = (minute: number, more: object = {}) => ({
  id: `m-user-${minute}`,
  createdBy: "user",
  createdAt: at(minute),
  runId: "run-user",
  ...more,
});
const USER = said(5);
/** The window was told that a request waits for its user. */
const waits = (minute: number) => ({
  id: `fwai-agent-task-approval:request-${minute}`,
  createdBy: "agent",
  createdAt: at(minute),
  runId: "run-user",
  notification: { source: { kind: "system" } },
});
const WAKE = waits(4);

const thread = (id: string, parent: string | null = WINDOW, more: object = {}) =>
  ({
    id,
    runtimeMode: "approval-required",
    deletedAt: null,
    archivedAt: null,
    lineage: { parentThreadId: parent, relationshipToParent: parent === null ? null : "subagent" },
    ...more,
  }) as unknown as Parameters<typeof checkTaskGrant>[2];

const OPENED_THREAD = { id: OPENED, runtimeMode: "approval-required" } as const;

/** The window's run holds `messages`; the opened thread holds `there`. */
const world = (
  messages: ReadonlyArray<object> = [USER],
  there: ReadonlyArray<object> = [],
  { on = true, of = {} }: { readonly on?: boolean; readonly of?: object } = {},
) => {
  const approvals = new Map<string, string>();
  let opened: ReadonlyArray<AgentOpenedThread> = [];
  const threads = {
    getThreadRecords: (
      id: string,
      _fields: unknown,
      options?: { readonly messageRunIds?: ReadonlyArray<string> },
    ) =>
      Effect.succeed({
        thread: thread(id, id === WINDOW || id === OPENED ? null : WINDOW, id === OPENED ? of : {}),
        messages: (id === WINDOW ? messages : there).filter(
          (message) =>
            options?.messageRunIds === undefined ||
            ("runId" in message && options.messageRunIds.some((runId) => runId === message.runId)),
        ),
        contextTransfers: [],
      }),
  } as unknown as Parameters<typeof checkTaskGrant>[1];
  const agents = {
    currentWindow: Effect.succeed(on ? WINDOW : null),
    mayApproveTask: (id: string, mode: string) => Effect.succeed(approvals.get(id) === mode),
    setTaskGrant: (id: string, mode: string | null) =>
      Effect.sync(() => void (mode === null ? approvals.delete(id) : approvals.set(id, mode))),
    openedThread: (id: string) => Effect.succeed(opened.find((entry) => entry.threadId === id)),
    recordOpenedThread: (record: Parameters<typeof newOpenedThread>[0]) =>
      Effect.sync(() => void (opened = withOpenedThread(opened, newOpenedThread(record)))),
    setManaged: (id: string, managed: boolean) =>
      Effect.sync(() => void (opened = opened.map((o) => ({ ...o, released: !managed })))),
  } as unknown as PersonalAgentService.PersonalAgentService["Service"];
  const provide = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(Effect.provideService(PersonalAgentService.PersonalAgentService, agents));
  return {
    approvals,
    opened: () => opened,
    threads,
    provide,
    configure: (
      input: Parameters<typeof checkTaskGrant>[3],
      target = thread("task"),
      from = scope(),
    ) => provide(Effect.flatten(checkTaskGrant(from, threads, target, input))).pipe(Effect.result),
  };
};

const scope = (run: Partial<FwaiCallerRun> = {}, threadId: string = WINDOW) =>
  ({
    environmentId: EnvironmentId.make("env"),
    requestNamespace: "s",
    issuedAt: 1,
    capabilities: new Set(["orchestration"]),
    client: undefined,
    thread: {
      threadId: ThreadId.make(threadId),
      providerSessionId: "s",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    fwaiRun: { runId: RunId.make("run-user"), ...run },
  }) as McpInvocationContext.McpInvocationScope;

const NOT_ALLOWED = [
  ["another thread", scope({}, "thread-1")],
  ["a check-in", scope({ unattended: true })],
  ["another account's run", scope({ actingAccountId: "bob" })],
  ["a group chat's run", scope({ originBotDeliveryId: "d" })],
  ["a fenced link's run", scope({ fencedLink: true })],
  ["an unknown run", scope({ runId: undefined })],
] as const;

it.effect("the user leaves a supervised task to the window, and takes it back", () =>
  Effect.gen(function* () {
    const { approvals, configure } = world();
    expect((yield* configure({ approveForUser: true }))._tag).toBe("Success");
    expect([...approvals]).toEqual([["task", "approval-required"]]);
    expect((yield* configure({ approveForUser: false }))._tag).toBe("Success");
    expect([...approvals]).toEqual([]);
  }),
);

it.effect("refuses that permission from anywhere but a reply to the user", () =>
  Effect.gen(function* () {
    const own = world();
    for (const [why, from] of NOT_ALLOWED) {
      expect((yield* own.configure({ approveForUser: true }, thread("task"), from))._tag, why).toBe(
        "Failure",
      );
      const asked = checkApproveForUser(from, own.threads, { approveForUser: true });
      expect((yield* own.provide(asked).pipe(Effect.result))._tag, why).toBe("Failure");
    }
    // A wake for the very request cannot give itself the permission, nor raise the mode instead.
    const woken = world([WAKE]);
    expect((yield* woken.configure({ approveForUser: true }))._tag).toBe("Failure");
    expect((yield* woken.configure({ runtimeMode: "auto" }))._tag).toBe("Failure");
    expect((yield* woken.configure({ runtimeMode: "approval-required" }))._tag).toBe("Success");
    expect((yield* world([WAKE, USER]).configure({ approveForUser: true }))._tag).toBe("Success");
    expect((yield* own.configure({ runtimeMode: "auto" }))._tag).toBe("Success");
    expect((yield* world([USER], [], { on: false }).configure({ approveForUser: true }))._tag).toBe(
      "Failure",
    );
    for (const [why, target] of [
      ["a task's own task", thread("grandchild", "task")],
      ["a colleague's work", thread("personal-agent-work-areq_1", null)],
      ["work of it", thread("task", WINDOW, { originAgentRequestId: "areq_1" })],
      ["the user's own thread", thread("users", null)],
    ] as const) {
      expect((yield* own.configure({ approveForUser: true }, target))._tag, why).toBe("Failure");
    }
    const remote = checkApproveForUser(scope(), own.threads, {
      approveForUser: true,
      target: { environmentId: "elsewhere" },
    });
    expect((yield* own.provide(remote).pipe(Effect.result))._tag).toBe("Failure");
    expect(own.approvals.size).toBe(0);
  }),
);

it.effect("only the window's own attended run makes an opened thread the window's", () =>
  Effect.gen(function* () {
    const own = world();
    for (const [why, from] of NOT_ALLOWED) {
      expect(yield* own.provide(recordOpenedThread(from, OPENED_THREAD, true)), why).toBe(false);
    }
    expect(own.opened()).toEqual([]);
    expect(yield* own.provide(recordOpenedThread(scope(), OPENED_THREAD, true))).toBe(true);
    const settings = own.provide(windowSettingsOf(scope(), own.threads, OPENED));
    expect(yield* settings).toEqual({ managed: true });
    expect((yield* own.configure({ approveForUser: true }, thread(OPENED, null)))._tag).toBe(
      "Success",
    );
    // The user's word gives it away and back, and only for a thread this window opened.
    expect((yield* own.configure({ managed: false }, thread(OPENED, null)))._tag).toBe("Success");
    expect((yield* settings).managed).toBe(false);
    expect((yield* own.configure({ managed: true }, thread("users", null)))._tag).toBe("Failure");
    for (const [why, from] of NOT_ALLOWED) {
      const result = yield* own.configure({ managed: true }, thread(OPENED, null), from);
      expect(result._tag, why).toBe("Failure");
    }
  }),
);

it.effect("what the user wrote in an opened thread outweighs what they said before", () =>
  Effect.gen(function* () {
    const attempt = Effect.fnUntraced(function* (
      window: ReadonlyArray<object>,
      there: ReadonlyArray<object>,
      input: Parameters<typeof checkTaskGrant>[3],
      of: object = {},
    ) {
      const own = world(window, there, { of });
      yield* own.provide(recordOpenedThread(scope(), OPENED_THREAD, true));
      const result = yield* own.configure(input, thread(OPENED, null));
      return { result: result._tag, grants: own.approvals.size };
    });
    const both = { managed: true, approveForUser: true };
    // They took it over while the run they had started before was still going.
    for (const there of [said(6), said(5), said(6, { id: "approval-feedback:r" })]) {
      for (const input of [both, { managed: true }, { approveForUser: true }]) {
        const tried = yield* attempt([USER], [there], input);
        expect(tried, JSON.stringify([there.id, input])).toMatchObject({
          result: "Failure",
          grants: 0,
        });
      }
      expect((yield* attempt([USER], [there], { runtimeMode: "auto" })).result).toBe("Failure");
    }
    // A newer word here hands it over, and an answer to its question is no takeover.
    expect(yield* attempt([USER, said(7)], [said(6)], both)).toMatchObject({
      result: "Success",
      grants: 1,
    });
    const answered = said(6, { id: "async-answer:r" });
    expect((yield* attempt([USER], [answered], { approveForUser: true })).result).toBe("Success");
    // Whatever they say, a thread others can reach is not the window's.
    const shared = { shares: [{ status: "active" }] };
    expect((yield* attempt([said(7)], [], both, shared)).result).toBe("Failure");
    expect((yield* attempt([said(7)], [], { approveForUser: true }, shared)).result).toBe(
      "Failure",
    );
  }),
);

it.effect("what the user said before they were told of a request is no answer to it", () =>
  Effect.gen(function* () {
    for (const input of [{ approveForUser: true }, { runtimeMode: "auto" }] as const) {
      expect((yield* world([USER, waits(6)]).configure(input))._tag).toBe("Failure");
      expect((yield* world([USER, waits(6), said(7)]).configure(input))._tag).toBe("Success");
      // A message of another run of the window counts for nothing in this one.
      expect((yield* world([said(5, { runId: "run-old" })]).configure(input))._tag).toBe("Failure");
    }
  }),
);

it.effect("the permission is only for a supervised task, in the mode it was given for", () =>
  Effect.gen(function* () {
    const own = world();
    const auto = thread("task", WINDOW, { runtimeMode: "auto" });
    expect((yield* own.configure({ approveForUser: true }, auto))._tag).toBe("Failure");
    expect((yield* own.configure({ approveForUser: true, runtimeMode: "auto" }))._tag).toBe(
      "Failure",
    );
    expect(own.approvals.size).toBe(0);
    const edits = { approveForUser: true, runtimeMode: "auto-accept-edits" } as const;
    expect((yield* own.configure(edits, auto))._tag).toBe("Success");
    expect([...own.approvals]).toEqual([["task", "auto-accept-edits"]]);
  }),
);

it.effect("a repeated launch gives back neither the thread nor the permission", () =>
  Effect.gen(function* () {
    const own = world();
    const launch = (fresh: boolean) =>
      own.provide(recordOpenedThread(scope(), OPENED_THREAD, fresh, { approveForUser: true }));
    expect(yield* launch(false)).toBe(false);
    expect(own.opened()).toEqual([]);
    expect(yield* launch(true)).toBe(true);
    expect([...own.approvals]).toEqual([[OPENED, "approval-required"]]);
    own.approvals.clear();
    expect(yield* launch(false)).toBe(true);
    expect(own.approvals.size).toBe(0);
  }),
);
