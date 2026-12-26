import type {
  FwaiPluginBridgeReadOp,
  FwaiPluginBridgeWriteOp,
  FwaiPluginPermission,
} from "@t3tools/contracts";
import { FWAI_PLUGIN_NOTIFICATIONS } from "@t3tools/shared/fwaiPluginBridge";
import { describe, expect, it } from "vite-plus/test";

import { type FwaiPluginWriteRequest, makeFwaiPluginHost } from "./host.ts";

interface Reply {
  readonly id?: string;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

function setup(
  input: {
    readonly permissions?: ReadonlyArray<FwaiPluginPermission>;
    readonly visible?: boolean;
    readonly dialogOpen?: boolean;
  } = {},
) {
  const sent: Array<Reply> = [];
  const reads: Array<FwaiPluginBridgeReadOp> = [];
  const writes: Array<FwaiPluginBridgeWriteOp> = [];
  const confirms: Array<FwaiPluginWriteRequest> = [];
  const signals: Array<AbortSignal> = [];
  const generated: Array<unknown> = [];
  const answers: Array<(answer: boolean) => void> = [];
  let asked = Promise.withResolvers<void>();
  let next = 0;
  const host = makeFwaiPluginHost({
    plugin: { pluginId: "board", environmentId: "env-1", name: "Board", version: "1.0.0" },
    platform: "web",
    post: (message) => sent.push(message as Reply),
    context: () => ({ theme: { appearance: "dark", variables: {} }, locale: "en" }),
    permissions: () => input.permissions ?? [],
    isVisible: () => input.visible ?? true,
    isConfirmDialogActive: () => input.dialogOpen ?? false,
    confirmWrite: (request, signal) => {
      confirms.push(request);
      signals.push(signal);
      asked.resolve();
      asked = Promise.withResolvers<void>();
      return new Promise((resolve) => answers.push(resolve));
    },
    read: async (op) => {
      reads.push(op);
      if (op._tag === "storage.get") return { _tag: "storage.get", entry: null };
      throw new Error("unexpected read");
    },
    write: async (op) => {
      writes.push(op);
      if (op._tag === "threads.sendMessage") {
        return { _tag: "threads.sendMessage", threadId: op.threadId };
      }
      throw new Error("unexpected write");
    },
    generate: async (request) => {
      generated.push(request);
      return { text: '{"ok":true}', json: { ok: true } };
    },
    projects: () => [{ id: "project-1", name: "Site" }],
    threadTitle: async (threadId) => (threadId === "thread-1" ? "Release notes" : null),
    openThread: () => undefined,
  });
  /** Starts a call; `done` settles once the host replied. */
  const start = (method: string, params: unknown, userActivation = false) => {
    const id = `call-${next++}`;
    const done = host.receive(
      { jsonrpc: "2.0", id, method: `fwai/${method}`, params },
      { userActivation },
    );
    return { id, done };
  };
  const call = async (method: string, params: unknown, userActivation = false) => {
    const started = start(method, params, userActivation);
    await started.done;
    return started.id;
  };
  return {
    host,
    sent,
    reads,
    writes,
    confirms,
    signals,
    generated,
    answers,
    start,
    call,
    /** Resolves once the host shows its next confirmation. */
    nextConfirmation: () => asked.promise,
    replyTo: (id: string) => sent.find((message) => message.id === id),
  };
}

describe("makeFwaiPluginHost", () => {
  it("refuses a call whose permission the owner did not approve, before any request", async () => {
    const harness = setup({ permissions: ["environment:read"] });
    const id = await harness.call("storage.get", { key: "todos" });
    expect(harness.replyTo(id)?.error?.code).toBe("permission_denied");
    expect(harness.reads).toEqual([]);

    const allowed = setup({ permissions: ["storage:kv"] });
    const okId = await allowed.call("storage.get", { key: "todos" });
    expect(allowed.replyTo(okId)?.result).toBeNull();
    expect(allowed.reads).toEqual([{ _tag: "storage.get", key: "todos" }]);
  });

  it("asks before every thread write with its full text, and sends only once confirmed", async () => {
    const harness = setup({ permissions: ["threads:write"] });
    const text = "Summarise this week:\n\n  - item one\n  - item two\n".repeat(50);
    const params = { threadId: "thread-1", text };

    const unactivated = await harness.call("threads.sendMessage", params);
    expect(harness.replyTo(unactivated)?.error?.code).toBe("user_activation_required");
    expect(harness.confirms).toEqual([]);

    const asked = harness.nextConfirmation();
    const declined = harness.start("threads.sendMessage", params, true);
    await asked;
    expect(harness.confirms).toEqual([
      { _tag: "threads.sendMessage", pluginName: "Board", threadTitle: "Release notes", text },
    ]);
    harness.answers.shift()!(false);
    await declined.done;
    expect(harness.replyTo(declined.id)?.error?.code).toBe("declined");
    expect(harness.writes).toEqual([]);

    const askedAgain = harness.nextConfirmation();
    const sent = harness.start("threads.sendMessage", params, true);
    await askedAgain;
    expect(harness.writes).toEqual([]);
    harness.answers.shift()!(true);
    await sent.done;
    expect(harness.writes).toEqual([{ _tag: "threads.sendMessage", threadId: "thread-1", text }]);
    expect(harness.replyTo(sent.id)?.result).toEqual({ threadId: "thread-1" });

    const elsewhere = await harness.call("threads.sendMessage", { threadId: "other", text }, true);
    expect(harness.replyTo(elsewhere)?.error?.code).toBe("not_found");
  });

  it("shows one confirmation at a time and never stacks one on another dialog", async () => {
    const harness = setup({ permissions: ["threads:write"] });
    const asked = harness.nextConfirmation();
    const first = harness.start("threads.sendMessage", { threadId: "thread-1", text: "a" }, true);
    await asked;
    const second = await harness.call(
      "threads.sendMessage",
      { threadId: "thread-1", text: "b" },
      true,
    );
    expect(harness.replyTo(second)?.error?.code).toBe("confirm_busy");
    expect(harness.confirms).toHaveLength(1);
    harness.answers.shift()!(true);
    await first.done;
    expect(harness.replyTo(first.id)?.result).toEqual({ threadId: "thread-1" });

    const busy = setup({ permissions: ["threads:write"], dialogOpen: true });
    const blocked = await busy.call(
      "threads.sendMessage",
      { threadId: "thread-1", text: "c" },
      true,
    );
    expect(busy.replyTo(blocked)?.error?.code).toBe("confirm_busy");
    expect(busy.confirms).toEqual([]);

    // Closing the plugin withdraws its open question, so the dialog lock is released.
    const closing = setup({ permissions: ["threads:write"] });
    const shown = closing.nextConfirmation();
    closing.start("threads.sendMessage", { threadId: "thread-1", text: "d" }, true);
    await shown;
    expect(closing.signals[0]?.aborted).toBe(false);
    closing.host.dispose();
    expect(closing.signals[0]?.aborted).toBe(true);
  });

  it("generates text only while the plugin is on screen", async () => {
    const hidden = setup({ permissions: ["model:generate"], visible: false });
    const refused = await hidden.call("model.generate", { prompt: "Hi" });
    expect(hidden.replyTo(refused)?.error?.code).toBe("not_visible");
    expect(hidden.generated).toEqual([]);

    const shown = setup({ permissions: ["model:generate"] });
    const schema = { type: "object", properties: { ok: { type: "boolean" } } };
    const id = await shown.call("model.generate", { prompt: "Hi", jsonSchema: schema });
    expect(shown.generated).toEqual([{ prompt: "Hi", jsonSchema: schema }]);
    expect(shown.replyTo(id)?.result).toEqual({ text: '{"ok":true}', structured: { ok: true } });
  });

  it("pushes KV sets and deletes to a storage subscriber only", async () => {
    const harness = setup({ permissions: ["storage:kv"] });
    const deleted = { key: "todos", revision: 4, deleted: true };
    harness.host.applyKvChanges([deleted]);
    expect(harness.sent).toEqual([]);

    await harness.call("storage.subscribe", {});
    harness.host.applyKvChanges([deleted]);
    expect(harness.sent.at(-1)).toEqual({
      jsonrpc: "2.0",
      method: FWAI_PLUGIN_NOTIFICATIONS.storage,
      params: deleted,
    });
  });
});
