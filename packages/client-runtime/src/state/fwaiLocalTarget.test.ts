import {
  CommandId,
  EnvironmentId,
  type FwaiKnownLocalDevice,
  FwaiLocalDeviceId,
  type FwaiLocalDeviceState,
  MessageId,
  type OrchestrationV2Command,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { dispatchWithLocalTarget, launchLocalTarget } from "../operations/fwaiLocalTarget.ts";
import {
  fwaiCloudDevices,
  fwaiCwdSyncedOn,
  fwaiDefaultLocalTarget,
  fwaiDesktopLocalTarget,
  fwaiLocalTargetChoices,
  fwaiThreadLocalCwd,
  setFwaiLocalTarget,
} from "./fwaiLocalTarget.ts";

const CLOUD = EnvironmentId.make("cloud-env");
const MAC = FwaiLocalDeviceId.make("11111111-1111-4111-8111-111111111111");
const WIN = FwaiLocalDeviceId.make("22222222-2222-4222-8222-222222222222");
const OLD = FwaiLocalDeviceId.make("33333333-3333-4333-8333-333333333333");
const AT = "2026-12-01T00:00:00.000Z";

const device = (
  deviceId: FwaiLocalDeviceId,
  name: string,
  overrides: {
    readonly online?: boolean;
    readonly enabled?: boolean;
    readonly remotePaths?: ReadonlyArray<string>;
  } = {},
): FwaiKnownLocalDevice =>
  ({
    deviceId,
    name,
    platform: "macos",
    osVersion: "15.2",
    arch: "arm64",
    shell: "zsh",
    online: overrides.online ?? true,
    status: {
      enabled: overrides.enabled ?? true,
      syncedFolders: (overrides.remotePaths ?? []).map((remotePath, index) => ({
        bindingId: `binding000${index}`,
        remotePath,
        localPath: `/Users/me/code${index}`,
      })),
    },
    firstSeenAt: AT,
    lastSeenAt: AT,
  }) as FwaiKnownLocalDevice;

describe("fwaiCwdSyncedOn", () => {
  const folders = device(MAC, "Mac", { remotePaths: ["/home/me/workspace/app/"] }).status
    .syncedFolders;

  it("covers the bound folder and what lies inside it", () => {
    expect(fwaiCwdSyncedOn("/home/me/workspace/app", folders)).toBe(true);
    expect(fwaiCwdSyncedOn("/home/me/workspace/app/packages/web", folders)).toBe(true);
  });

  it("does not cover a sibling sharing a prefix, a worktree elsewhere, or no folder", () => {
    expect(fwaiCwdSyncedOn("/home/me/workspace/app-2", folders)).toBe(false);
    expect(fwaiCwdSyncedOn("/home/me/.fwai/worktrees/app/feature", folders)).toBe(false);
    expect(fwaiCwdSyncedOn(null, folders)).toBe(false);
  });
});

describe("fwaiThreadLocalCwd", () => {
  it("uses the worktree, else the project root, and nothing for a worktree not made yet", () => {
    expect(
      fwaiThreadLocalCwd({ workspaceRoot: "/p", worktreePath: "/w", newWorktree: false }),
    ).toBe("/w");
    expect(
      fwaiThreadLocalCwd({ workspaceRoot: "/p", worktreePath: null, newWorktree: false }),
    ).toBe("/p");
    expect(fwaiThreadLocalCwd({ workspaceRoot: "/p", worktreePath: null, newWorktree: true })).toBe(
      null,
    );
  });
});

describe("fwaiLocalTargetChoices", () => {
  it("lists online computers that allow commands, synced ones first", () => {
    const choices = fwaiLocalTargetChoices(
      [
        device(WIN, "A Windows PC"),
        device(MAC, "Mac", { remotePaths: ["/home/me/workspace/app"] }),
        device(OLD, "Offline", { online: false }),
      ],
      "/home/me/workspace/app",
    );
    expect(choices.unavailable).toBeNull();
    expect(choices.options.map((option) => [option.deviceId, option.synced])).toEqual([
      [MAC, true],
      [WIN, false],
    ]);
  });

  it("names a computer like this client names its local environment, else as reported", () => {
    const mac = {
      ...device(MAC, "zr33's Mac mini (2)"),
      environmentId: EnvironmentId.make("mac-env"),
    };
    const win = { ...device(WIN, "Gaming PC"), environmentId: EnvironmentId.make("win-env") };
    const labels = new Map([[EnvironmentId.make("mac-env"), "Studio"]]);
    const { options } = fwaiLocalTargetChoices([mac, win, device(OLD, "Old")], null, (id) =>
      labels.get(id),
    );
    expect(options.map((option) => option.name)).toEqual(["Gaming PC", "Old", "Studio"]);
    expect(fwaiLocalTargetChoices([mac], null).options[0]?.name).toBe("zr33's Mac mini (2)");
  });

  it("says why no computer can run commands", () => {
    expect(fwaiLocalTargetChoices([], "/x").unavailable).toBe("never-installed");
    expect(fwaiLocalTargetChoices([device(MAC, "Mac", { online: false })], "/x").unavailable).toBe(
      "all-offline",
    );
    expect(
      fwaiLocalTargetChoices(
        [device(MAC, "Mac", { enabled: false }), device(WIN, "PC", { online: false })],
        "/x",
      ).unavailable,
    ).toBe("all-disabled");
  });
});

describe("fwaiDefaultLocalTarget", () => {
  const { options } = fwaiLocalTargetChoices(
    [device(WIN, "PC"), device(MAC, "Mac", { remotePaths: ["/app"] })],
    "/app",
  );

  it("prefers the pick, then the remembered computer, then the first synced one", () => {
    expect(fwaiDefaultLocalTarget(options, { picked: WIN, remembered: MAC })?.deviceId).toBe(WIN);
    expect(fwaiDefaultLocalTarget(options, { picked: null, remembered: WIN })?.deviceId).toBe(WIN);
    expect(fwaiDefaultLocalTarget(options, { picked: null, remembered: OLD })?.deviceId).toBe(MAC);
    expect(fwaiDefaultLocalTarget([], { picked: null, remembered: null })).toBeNull();
  });
});

describe("fwaiCloudDevices", () => {
  it("is null outside a cloud environment and on servers that do not say", () => {
    expect(fwaiCloudDevices({ devices: [], cloud: false })).toBeNull();
    expect(fwaiCloudDevices({ devices: [] })).toBeNull();
    expect(fwaiCloudDevices(null)).toBeNull();
    expect(fwaiCloudDevices({ devices: [], cloud: true })).toEqual([]);
  });
});

describe("fwaiDesktopLocalTarget", () => {
  const state = (
    enabled: boolean,
    status: "connected" | "disconnected",
    environmentId: EnvironmentId | null = CLOUD,
  ) =>
    ({
      device: device(MAC, "Mac"),
      status: { enabled, syncedFolders: [] },
      connection: { status, environmentId, reason: null, message: null, since: AT },
      proofKeyThumbprint: null,
      runningExecutions: 0,
    }) as unknown as FwaiLocalDeviceState;

  it("runs on this computer when it allows commands and is linked to the thread's environment", () => {
    expect(fwaiDesktopLocalTarget(state(true, "connected"), CLOUD)).toEqual({
      type: "ready",
      deviceId: MAC,
    });
  });

  it("says why it cannot, still naming this computer", () => {
    expect(fwaiDesktopLocalTarget(state(false, "connected"), CLOUD).type).toBe("disabled");
    expect(fwaiDesktopLocalTarget(state(true, "disconnected"), CLOUD).type).toBe("not-connected");
    expect(
      fwaiDesktopLocalTarget(state(true, "connected", EnvironmentId.make("other")), CLOUD).type,
    ).toBe("not-connected");
    expect(fwaiDesktopLocalTarget(null, CLOUD).type).toBe("no-local-environment");
    expect(fwaiDesktopLocalTarget(undefined, CLOUD).type).toBe("loading");
  });
});

describe("dispatchWithLocalTarget", () => {
  const supervisor = {
    target: { environmentId: CLOUD },
  } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  const threadId = ThreadId.make("thread-local-target");
  const message: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> = {
    type: "message.dispatch",
    commandId: CommandId.make("send-1"),
    threadId,
    messageId: MessageId.make("message-1"),
    text: "run the tests",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  };
  const run = <A>(effect: Effect.Effect<A, never, EnvironmentSupervisor.EnvironmentSupervisor>) =>
    effect.pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
  const recorder = () => {
    const commands: OrchestrationV2Command[] = [];
    return {
      commands,
      dispatch: (command: OrchestrationV2Command) =>
        Effect.sync(() => {
          commands.push(command);
        }),
    };
  };

  it.effect("sends without a computer when the thread has none", () =>
    Effect.gen(function* () {
      setFwaiLocalTarget(CLOUD, threadId, null);
      const { commands, dispatch } = recorder();
      yield* run(dispatchWithLocalTarget(message, dispatch));
      expect(commands).toEqual([message]);
    }),
  );

  it.effect("names the picked computer and makes the thread remember it", () =>
    Effect.gen(function* () {
      setFwaiLocalTarget(CLOUD, threadId, { deviceId: MAC, remembered: WIN });
      const { commands, dispatch } = recorder();
      yield* run(dispatchWithLocalTarget(message, dispatch));
      expect(commands).toEqual([
        {
          type: "thread.metadata.update",
          commandId: "send-1:fwai-local-target",
          threadId,
          fwaiLocalTarget: MAC,
        },
        { ...message, localTarget: MAC },
      ]);
    }),
  );

  it.effect("does not update a thread that already remembers it", () =>
    Effect.gen(function* () {
      setFwaiLocalTarget(CLOUD, threadId, { deviceId: MAC, remembered: MAC });
      const { commands, dispatch } = recorder();
      yield* run(dispatchWithLocalTarget(message, dispatch));
      expect(commands).toEqual([{ ...message, localTarget: MAC }]);
    }),
  );

  it.effect("names the picked computer on a launch's first message, with no update", () =>
    Effect.gen(function* () {
      setFwaiLocalTarget(CLOUD, threadId, { deviceId: WIN, remembered: null });
      expect(yield* run(launchLocalTarget(threadId))).toEqual({ localTarget: WIN });
      setFwaiLocalTarget(CLOUD, threadId, null);
      expect(yield* run(launchLocalTarget(threadId))).toEqual({});
    }),
  );
});
