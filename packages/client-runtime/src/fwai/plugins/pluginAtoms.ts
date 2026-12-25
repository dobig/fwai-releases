// fwai: plugin subscriptions and commands for one environment. Callers subscribe only to the
// account's own environments: a shared environment's plugins are its owner's.
import {
  type EnvironmentId,
  FWAI_PLUGIN_WS_METHODS as M,
  type FwaiPluginSubscribeInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import type { Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../../connection/registry.ts";
import type { PreparedConnection } from "../../connection/model.ts";
import { resolveAssetUrl } from "../../state/assets.ts";
import { mintMediaTicket } from "../../state/deviceHubAccess.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  createRuntimeCommand,
} from "../../state/runtime.ts";
import { type FwaiPluginState, reduceFwaiPluginEvent } from "./pluginState.ts";

/** Every plugin of an environment, without KV entries. Pass this one object. */
export const FWAI_PLUGIN_LIST_INPUT: FwaiPluginSubscribeInput = {};

export class FwaiPluginUploadError extends Schema.TaggedError<FwaiPluginUploadError>()(
  "FwaiPluginUploadError",
  {
    /** The UI words each reason; `detail` is the server's own (English) explanation. */
    reason: Schema.Literals(["offline", "unauthorized", "network", "rejected"]),
    status: Schema.NullOr(Schema.Number),
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export function createFwaiPluginAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | HttpClient.HttpClient | R, E>,
  options: {
    readonly readPreparedConnection: (environmentId: EnvironmentId) => PreparedConnection | null;
  },
) {
  const command = <T extends (typeof M)[Exclude<keyof typeof M, "pluginsSubscribe">]>(
    tag: T,
    label: string,
  ) =>
    createEnvironmentRpcCommand(runtime, {
      label: `environment-command:fwai-plugins:${label}`,
      tag,
    });

  return {
    /** `{}` lists the plugins; `{ pluginId }` adds that plugin's KV entries and their changes. */
    state: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:fwai-plugins",
      tag: M.pluginsSubscribe,
      transform: (stream) =>
        stream.pipe(
          Stream.scan((): FwaiPluginState | null => null, reduceFwaiPluginEvent),
          Stream.filter((state): state is FwaiPluginState => state !== null),
        ),
    }),
    prepareZipUpload: command(M.pluginsPrepareZipUpload, "prepare-zip-upload"),
    inspectSource: command(M.pluginsInspectSource, "inspect-source"),
    confirmInstall: command(M.pluginsConfirmInstall, "confirm-install"),
    inspectPendingRevision: command(M.pluginsInspectPendingRevision, "inspect-pending"),
    approvePendingRevision: command(M.pluginsApprovePendingRevision, "approve-pending"),
    discardPendingRevision: command(M.pluginsDiscardPendingRevision, "discard-pending"),
    setEnabled: command(M.pluginsSetEnabled, "set-enabled"),
    uninstall: command(M.pluginsUninstall, "uninstall"),
    bridgeRead: command(M.pluginsBridgeRead, "bridge-read"),
    bridgeWrite: command(M.pluginsBridgeWrite, "bridge-write"),
    bridgeModelGenerate: command(M.pluginsBridgeModelGenerate, "bridge-model-generate"),
    /**
     * POSTs an archive to the URL `prepareZipUpload` returned: with the session cookie, or a media
     * ticket for bearer and DPoP sessions, which cross-origin requests cannot send as headers.
     */
    uploadZip: createRuntimeCommand(runtime, {
      label: "environment-command:fwai-plugins:upload-zip",
      execute: Effect.fn("FwaiPlugins.uploadZip")(function* (input: {
        readonly environmentId: EnvironmentId;
        readonly relativeUrl: string;
        readonly bytes: Uint8Array;
      }) {
        const prepared = options.readPreparedConnection(input.environmentId);
        const url =
          prepared === null ? null : resolveAssetUrl(prepared.httpBaseUrl, input.relativeUrl);
        if (prepared === null || url === null) {
          return yield* new FwaiPluginUploadError({ reason: "offline", status: null });
        }
        const target = new URL(url);
        if (prepared.httpAuthorization !== null) {
          const ticket = yield* mintMediaTicket(prepared).pipe(
            Effect.mapError(
              (cause) => new FwaiPluginUploadError({ reason: "unauthorized", status: null, cause }),
            ),
          );
          target.searchParams.set("wsTicket", Redacted.value(ticket.ticket));
        }
        const client = yield* HttpClient.HttpClient;
        const request = HttpClientRequest.post(target.toString()).pipe(
          HttpClientRequest.bodyUint8Array(input.bytes, "application/zip"),
        );
        const send = client.execute(request);
        const response = yield* (
          prepared.httpAuthorization === null
            ? send.pipe(
                Effect.provideService(FetchHttpClient.RequestInit, { credentials: "include" }),
              )
            : send
        ).pipe(
          Effect.mapError(
            (cause) => new FwaiPluginUploadError({ reason: "network", status: null, cause }),
          ),
        );
        if (response.status === 204) return;
        const detail = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
        return yield* new FwaiPluginUploadError({
          reason: "rejected",
          status: response.status,
          ...(detail.trim() === "" ? {} : { detail: detail.trim() }),
        });
      }),
    }),
  };
}

export type FwaiPluginAtoms = ReturnType<typeof createFwaiPluginAtoms>;
