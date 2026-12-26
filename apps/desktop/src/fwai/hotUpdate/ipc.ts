import {
  type DesktopUpdateActionResult,
  type DesktopUpdateCheckResult,
  FwaiDesktopHotUpdateState,
  fwaiDesktopFullUpdateOffered,
  withFwaiDesktopHotUpdate,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopIpc from "../../ipc/DesktopIpc.ts";
import * as DesktopUpdates from "../../updates/DesktopUpdates.ts";
import * as Channels from "./channels.ts";
import * as FwaiHotUpdates from "./FwaiHotUpdates.ts";

const getState = DesktopIpc.makeIpcMethod({
  channel: Channels.FWAI_HOT_UPDATE_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(FwaiDesktopHotUpdateState),
  handler: Effect.fn("desktop.ipc.fwaiHotUpdate.getState")(function* () {
    const hot = yield* FwaiHotUpdates.current;
    return Option.isSome(hot) ? yield* hot.value.state : null;
  }),
});

const confirmLoaded = DesktopIpc.makeIpcMethod({
  channel: Channels.FWAI_HOT_UPDATE_CONFIRM_LOADED_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.fwaiHotUpdate.confirmLoaded")(function* () {
    const hot = yield* FwaiHotUpdates.current;
    if (Option.isSome(hot)) yield* hot.value.confirmLoaded;
  }),
});

export const installFwaiHotUpdateIpc = Effect.fn("desktop.ipc.fwaiHotUpdate.install")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  yield* ipc.handle(getState);
  yield* ipc.handle(confirmLoaded);
});

const decodeCheckResult = Schema.decodeUnknownEffect(Schema.Struct({ checked: Schema.Boolean }));
const decodeExpectedVersion = Schema.decodeUnknownEffect(Schema.UndefinedOr(Schema.String));

/**
 * The hot update, when the full update offers nothing and `pick` finds it in a state to act on;
 * otherwise undefined and the full update's own handler runs.
 */
const hotRoute = Effect.fn("desktop.ipc.fwaiHotUpdate.route")(function* (
  pick: (state: FwaiDesktopHotUpdateState) => boolean,
) {
  const hot = yield* FwaiHotUpdates.current;
  if (Option.isNone(hot)) return undefined;
  const full = yield* (yield* DesktopUpdates.DesktopUpdates).getState;
  const state = yield* hot.value.state;
  if (fwaiDesktopFullUpdateOffered(full) || !state.enabled || !pick(state)) return undefined;
  return { hot: hot.value, full };
});

/** `downloadUpdate`, which downloads an offered hot update when there is no full one. */
export const withHotUpdateDownload = <E, R>(
  method: DesktopIpc.DesktopIpcMethod<E, R>,
): DesktopIpc.DesktopIpcMethod<E, R | DesktopUpdates.DesktopUpdates> => ({
  channel: method.channel,
  handler: Effect.fn("desktop.ipc.fwaiHotUpdate.download")(function* (raw, event) {
    const route = yield* hotRoute((state) => state.status === "available");
    if (route === undefined) return yield* method.handler(raw, event);
    const completed = yield* route.hot.download;
    return {
      accepted: true,
      completed,
      state: withFwaiDesktopHotUpdate(route.full, yield* route.hot.state),
    } satisfies DesktopUpdateActionResult;
  }),
});

/**
 * `installUpdate`, which restarts into a ready hot update when there is no full one. The renderer
 * asks the user first, as for a full update; nothing else restarts the app.
 */
export const withHotUpdateInstall = <E, R>(
  method: DesktopIpc.DesktopIpcMethod<E, R>,
): DesktopIpc.DesktopIpcMethod<E | Schema.SchemaError, R | DesktopUpdates.DesktopUpdates> => ({
  channel: method.channel,
  handler: Effect.fn("desktop.ipc.fwaiHotUpdate.installUpdate")(function* (raw, event) {
    const expected = yield* decodeExpectedVersion(raw);
    const route = yield* hotRoute(
      (state) =>
        state.status === "ready" &&
        state.next !== null &&
        (expected === undefined || expected === state.next.version),
    );
    if (route === undefined) return yield* method.handler(raw, event);
    const accepted = yield* route.hot.apply;
    return {
      accepted,
      completed: false,
      state: withFwaiDesktopHotUpdate(route.full, yield* route.hot.state),
    } satisfies DesktopUpdateActionResult;
  }),
});

/**
 * `checkForUpdate`, which checks hot updates too, also where the full updater does not run (a
 * build without a full update feed): there it counts as checked.
 */
export const withHotUpdateCheck = <E, R>(
  method: DesktopIpc.DesktopIpcMethod<E, R>,
): DesktopIpc.DesktopIpcMethod<E | Schema.SchemaError, R | DesktopUpdates.DesktopUpdates> => ({
  channel: method.channel,
  handler: Effect.fn("desktop.ipc.fwaiHotUpdate.check")(function* (raw, event) {
    const hot = yield* FwaiHotUpdates.current;
    if (Option.isNone(hot) || !(yield* hot.value.state).enabled) {
      return yield* method.handler(raw, event);
    }
    const full = yield* decodeCheckResult(yield* hot.value.checkAlong(method.handler(raw, event)));
    const hotState = yield* hot.value.state;
    const state = withFwaiDesktopHotUpdate(
      yield* (yield* DesktopUpdates.DesktopUpdates).getState,
      hotState,
    );
    // A failed check that the state shows counts as checked, as the full updater's does.
    return {
      checked: full.checked || hotState.status !== "error" || state.status === "error",
      state,
    } satisfies DesktopUpdateCheckResult;
  }),
});
