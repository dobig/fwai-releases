import { T3Error } from "@t3tools/shared/voice/sessions";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  shells: [] as Array<Record<string, unknown>>,
  startTurn: vi.fn(),
  interruptTurn: vi.fn(),
}));

// fwai: no project here is the personal agent's.
vi.mock("../../fwai/personalAgent/agentProjects", () => ({
  readWithoutAgentProjects: <T>(projects: T) => projects,
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid-1" }));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: { readonly value?: unknown }) => atom.value,
    mount: () => () => undefined,
  },
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: {
    threadShellsAtom: {},
    environmentThreadsAtom: () => ({ value: state.shells }),
  },
  threadEnvironment: {
    startTurn: { run: state.startTurn },
    interruptTurn: { run: state.interruptTurn },
    respondToApproval: { run: vi.fn() },
  },
}));
vi.mock("../../state/orchestration", () => ({ orchestrationEnvironment: { v2: {} } }));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: { value: new Map() } },
}));
vi.mock("../../state/projects", () => ({
  environmentProjects: { projectsAtom: { value: [] } },
}));
vi.mock("../../connection/catalog", () => ({ environmentCatalog: { catalogValueAtom: {} } }));

const { mobileT3, scopedId } = await import("./mobileT3");

function setup() {
  state.shells = [
    {
      id: "thread-1",
      archivedAt: null,
      runtimeMode: "approval-required",
      interactionMode: "default",
    },
  ];
  state.startTurn.mockReset();
  state.interruptTurn.mockReset();
  return scopedId("env-1", "thread-1");
}

// The app's atom commands run as effects; voice mode settles them into success or a T3Error.
describe("mobileT3 commands", () => {
  it("sends through the start-turn command and settles once it succeeds", async () => {
    const threadId = setup();
    // Lazy like the real command: it runs only when voice mode runs it.
    state.startTurn.mockReturnValue(Effect.sync(() => ({ sequence: 3 })));
    await expect(mobileT3.send(threadId, "Run the tests", "queue")).resolves.toBeUndefined();
    expect(state.startTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        environmentId: "env-1",
        input: expect.objectContaining({
          threadId: "thread-1",
          creationSource: "mobile",
          dispatchMode: "queue",
          message: expect.objectContaining({ text: "Run the tests" }),
        }),
      }),
    );
  });

  it("reports a failed command as a T3Error naming the operation", async () => {
    const threadId = setup();
    state.startTurn.mockReturnValue(Effect.failSync(() => ({ _tag: "Offline" as const })));
    const sent = mobileT3.send(threadId, "Run the tests", "queue");
    await expect(sent).rejects.toBeInstanceOf(T3Error);
    await expect(sent).rejects.toThrow("发送失败");
  });

  it("stops a run through the interrupt command", async () => {
    const threadId = setup();
    state.interruptTurn.mockReturnValue(Effect.sync(() => ({ sequence: 4 })));
    await expect(mobileT3.interrupt(threadId)).resolves.toBeUndefined();
    state.interruptTurn.mockReturnValue(Effect.suspend(() => Effect.die("lost")));
    await expect(mobileT3.interrupt(threadId)).rejects.toThrow("停止失败");
  });
});
