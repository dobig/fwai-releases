import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import type { AtomCommandResult } from "../../state/runtime.ts";
import type { ThreadPendingApproval } from "../../state/threadRequests.ts";
import {
  createFocusBatchResponder,
  type FocusBatchDecision,
  type FocusBatchTarget,
} from "./focusBatch.ts";

const environmentId = EnvironmentId.make("env");
const target = (id: string): FocusBatchTarget => ({
  ref: { environmentId, threadId: ThreadId.make(`thread-${id}`) },
  requestId: RuntimeRequestId.make(id),
});
const approval = (id: string, overrides: Partial<ThreadPendingApproval> = {}) => ({
  approval: {
    requestId: RuntimeRequestId.make(id),
    requestKind: "command" as const,
    createdAt: "2026-12-22T00:00:00.000Z",
    detail: "vp test run a.ts",
    responseCapability: "live" as const,
    ...overrides,
  },
  access: { canRespond: true, sharedEnvironment: false },
});

type Respond = (
  target: FocusBatchTarget,
  decision: FocusBatchDecision,
) => Promise<AtomCommandResult<unknown, unknown> | undefined>;

function setup(pending: Record<string, ReturnType<typeof approval>>, respond: Respond) {
  const spy = vi.fn(respond);
  const responder = createFocusBatchResponder({
    respond: spy,
    current: (entry) => pending[entry.requestId] ?? null,
  });
  return { responder, respond: spy };
}

const ok = async () => AsyncResult.success(undefined);

describe("batch answers", () => {
  it("answers only the requests it was given, each with accept", async () => {
    const pending = { a: approval("a"), b: approval("b"), late: approval("late") };
    const { responder, respond } = setup(pending, ok);
    const results = await responder.run([target("a"), target("b")], "accept");
    expect(results.map((result) => [result.target.requestId, result.outcome])).toEqual([
      ["a", "answered"],
      ["b", "answered"],
    ]);
    expect(respond.mock.calls.map(([sent, decision]) => [sent.requestId, decision])).toEqual([
      ["a", "accept"],
      ["b", "accept"],
    ]);
  });

  it("returns each request's own result when some fail", async () => {
    const pending = { a: approval("a"), b: approval("b"), c: approval("c") };
    const { responder } = setup(pending, async (sent) =>
      sent.requestId === "b" ? AsyncResult.fail(new Error("socket closed")) : ok(),
    );
    const results = await responder.run(
      [target("a"), target("b"), target("c"), target("gone")],
      "accept",
    );
    expect(results.map((result) => result.outcome)).toEqual([
      "answered",
      "failed",
      "answered",
      "gone",
    ]);
  });

  it("checks each request again and skips one that is no longer routine", async () => {
    const pending = {
      a: approval("a"),
      warned: approval("warned", {
        options: [{ decision: "accept", label: "Once", warning: "Writes outside the worktree." }],
      }),
      noSession: approval("noSession", { options: [{ decision: "accept", label: "Once" }] }),
    };
    const { responder, respond } = setup(pending, ok);
    const results = await responder.run(
      [target("a"), target("warned"), target("noSession")],
      "acceptForSession",
    );
    expect(results.map((result) => result.outcome)).toEqual(["answered", "skipped", "skipped"]);
    expect(respond).toHaveBeenCalledOnce();
  });

  it("does not send a request again while a first tap is still answering it", async () => {
    const pending = { a: approval("a"), b: approval("b") };
    let release!: () => void;
    const held = new Promise<void>((done) => {
      release = done;
    });
    const { responder, respond } = setup(pending, async (sent) => {
      if (sent.requestId === "a") await held;
      return AsyncResult.success(undefined);
    });
    const first = responder.run([target("a")], "accept");
    expect(responder.isAnswering(target("a"))).toBe(true);
    const second = await responder.run([target("a"), target("a"), target("b")], "accept");
    expect(second.map((result) => [result.target.requestId, result.outcome])).toEqual([
      ["a", "inFlight"],
      ["b", "answered"],
    ]);
    release();
    expect((await first).map((result) => result.outcome)).toEqual(["answered"]);
    expect(respond.mock.calls.filter(([sent]) => sent.requestId === "a")).toHaveLength(1);
    expect(responder.isAnswering(target("a"))).toBe(false);
  });

  it("sends at most the concurrency limit at once", async () => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    const pending = Object.fromEntries(ids.map((id) => [id, approval(id)]));
    let active = 0;
    let peak = 0;
    const responder = createFocusBatchResponder({
      concurrency: 2,
      current: (entry) => pending[entry.requestId] ?? null,
      respond: async () => {
        active++;
        peak = Math.max(peak, active);
        await Promise.resolve();
        active--;
        return AsyncResult.success(undefined);
      },
    });
    const results = await responder.run(ids.map(target), "accept");
    expect(results.every((result) => result.outcome === "answered")).toBe(true);
    expect(peak).toBe(2);
  });
});
