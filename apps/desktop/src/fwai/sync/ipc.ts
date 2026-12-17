import {
  FwaiSyncAgentAccessResolutionInput,
  FwaiSyncBindingCreateInput,
  FwaiSyncBindingIdInput,
  FwaiSyncBindingView,
  FwaiSyncDeletionGuardInput,
  FwaiSyncEvent,
  FwaiSyncFlushResult,
  FwaiSyncListEventsInput,
  FwaiSyncUploadLimitInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopIpc from "../../ipc/DesktopIpc.ts";
import * as Channels from "./channels.ts";
import * as FwaiSync from "./FwaiSync.ts";
import { syncRunsInServer } from "./syncLocation.ts";

// Read optionally so the app's tests, which build without sync, keep their requirements.
const sync = Effect.serviceOption(FwaiSync.FwaiSync).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () =>
        Effect.fail(
          new FwaiSync.FwaiSyncUnavailableError({ reason: "Cloud sync is not running." }),
        ),
      onSome: Effect.succeed,
    }),
  ),
);

const list = DesktopIpc.makeIpcMethod({
  channel: Channels.FWAI_SYNC_LIST_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(FwaiSyncBindingView),
  handler: Effect.fn("desktop.ipc.fwaiSync.list")(function* () {
    return yield* (yield* sync).list;
  }),
});

const create = DesktopIpc.makeIpcMethod({
  channel: Channels.FWAI_SYNC_CREATE_CHANNEL,
  payload: FwaiSyncBindingCreateInput,
  result: FwaiSyncBindingView,
  handler: Effect.fn("desktop.ipc.fwaiSync.create")(function* (input) {
    return yield* (yield* sync).create(input);
  }),
});

const pause = DesktopIpc.makeIpcMethod({
  channel: Channels.FWAI_SYNC_PAUSE_CHANNEL,
  payload: FwaiSyncBindingIdInput,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.fwaiSync.pause")(function* ({ bindingId }) {
    yield* (yield* sync).pause(bindingId);
  }),
});

const resume = DesktopIpc.makeIpcMethod({
  channel: Channels.FWAI_SYNC_RESUME_CHANNEL,
  payload: FwaiSyncBindingIdInput,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.fwaiSync.resume")(function* ({ bindingId }) {
    yield* (yield* sync).resume(bindingId);
  }),
});

const remove = DesktopIpc.makeIpcMethod({
  channel: Channels.FWAI_SYNC_REMOVE_CHANNEL,
  payload: FwaiSyncBindingIdInput,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.fwaiSync.remove")(function* ({ bindingId }) {
    yield* (yield* sync).remove(bindingId);
  }),
});

const flush = DesktopIpc.makeIpcMethod({
  channel: Channels.FWAI_SYNC_FLUSH_CHANNEL,
  payload: FwaiSyncBindingIdInput,
  result: FwaiSyncFlushResult,
  handler: Effect.fn("desktop.ipc.fwaiSync.flush")(function* ({ bindingId }) {
    return yield* (yield* sync).flush(bindingId);
  }),
});

const setUploadLimit = DesktopIpc.makeIpcMethod({
  channel: Channels.FWAI_SYNC_SET_UPLOAD_LIMIT_CHANNEL,
  payload: FwaiSyncUploadLimitInput,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.fwaiSync.setUploadLimit")(function* (input) {
    yield* (yield* sync).setUploadLimit(input.bindingId, input.bytesPerSecond);
  }),
});

const resolveAgentAccess = DesktopIpc.makeIpcMethod({
  channel: Channels.FWAI_SYNC_AGENT_ACCESS_RESOLVE_CHANNEL,
  payload: FwaiSyncAgentAccessResolutionInput,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.fwaiSync.resolveAgentAccess")(function* (input) {
    yield* (yield* sync).resolveAgentAccess(input);
  }),
});

const confirmDeletions = DesktopIpc.makeIpcMethod({
  channel: Channels.FWAI_SYNC_CONFIRM_DELETIONS_CHANNEL,
  payload: FwaiSyncBindingIdInput,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.fwaiSync.confirmDeletions")(function* ({ bindingId }) {
    yield* (yield* sync).confirmDeletions(bindingId);
  }),
});

const discardDeletions = DesktopIpc.makeIpcMethod({
  channel: Channels.FWAI_SYNC_DISCARD_DELETIONS_CHANNEL,
  payload: FwaiSyncBindingIdInput,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.fwaiSync.discardDeletions")(function* ({ bindingId }) {
    yield* (yield* sync).discardDeletions(bindingId);
  }),
});

const setDeletionGuard = DesktopIpc.makeIpcMethod({
  channel: Channels.FWAI_SYNC_SET_DELETION_GUARD_CHANNEL,
  payload: FwaiSyncDeletionGuardInput,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.fwaiSync.setDeletionGuard")(function* (input) {
    yield* (yield* sync).setDeletionGuard(input.bindingId, input.guard);
  }),
});

const listEvents = DesktopIpc.makeIpcMethod({
  channel: Channels.FWAI_SYNC_LIST_EVENTS_CHANNEL,
  payload: FwaiSyncListEventsInput,
  result: Schema.Array(FwaiSyncEvent),
  handler: Effect.fn("desktop.ipc.fwaiSync.listEvents")(function* (input) {
    return yield* (yield* sync).listEvents(input.bindingId);
  }),
});

const runsInServer = DesktopIpc.makeSyncIpcMethod({
  channel: Channels.FWAI_SYNC_RUNS_IN_SERVER_CHANNEL,
  result: Schema.Boolean,
  handler: () =>
    Effect.map(DesktopEnvironment.DesktopEnvironment, (environment) =>
      syncRunsInServer(process.env, environment.platform),
    ),
});

/** Registers the cloud sync IPC and starts sync for the app's lifetime. */
export const installFwaiSync = Effect.fn("desktop.fwaiSync.install")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  for (const method of [
    list,
    create,
    pause,
    resume,
    remove,
    flush,
    setUploadLimit,
    resolveAgentAccess,
    confirmDeletions,
    discardDeletions,
    setDeletionGuard,
    listEvents,
  ]) {
    yield* ipc.handle(method);
  }
  yield* ipc.handleSync(runsInServer);
  const service = yield* Effect.serviceOption(FwaiSync.FwaiSync);
  if (Option.isSome(service)) yield* service.value.start;
});
