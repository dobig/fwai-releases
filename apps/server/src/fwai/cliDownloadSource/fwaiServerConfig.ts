import type {
  AuthAccountPrincipal,
  ServerConfig,
  ServerConfigStreamEvent,
} from "@t3tools/contracts";
import type { FwaiCliDownloadSourceKind } from "@t3tools/shared/fwaiCliDownloadSource";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { isCollaboratorPrincipal } from "../../threadShare/ThreadAccessPolicy.ts";
import { personalAgentProjectFields } from "../../personalAgent/personalAgentProjectConfig.ts";
import { FwaiCliDownloadSource } from "./FwaiCliDownloadSource.ts";

type Fields = Pick<ServerConfig, "fwaiCliDownloadSource">;

const toFields = (source: Option.Option<FwaiCliDownloadSourceKind>, mirrorBase: string): Fields =>
  Option.match(source, {
    onNone: () => ({}),
    onSome: (kind) => ({ fwaiCliDownloadSource: { source: kind, mirrorBase } }),
  });

/** The server config's download source; clients show official commands until it is known. */
const downloadSourceFields: Effect.Effect<Fields> = Effect.serviceOption(
  FwaiCliDownloadSource,
).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () => Effect.succeed<Fields>({}),
      onSome: (service) =>
        service.current.pipe(Effect.map((source) => toFields(source, service.mirrorBase))),
    }),
  ),
);

/** Every field fwai adds to the server config, as this session may see it. */
export const fwaiServerConfigFields = (session: {
  readonly principal?: AuthAccountPrincipal | undefined;
}) =>
  Effect.zipWith(
    downloadSourceFields,
    isCollaboratorPrincipal(session.principal) ? Effect.succeed({}) : personalAgentProjectFields,
    (source, agent) => ({ ...source, ...agent }),
  );

export interface FwaiConfigFieldsResolved {
  readonly type: "fwaiConfigFieldsResolved";
  readonly fields: Fields;
}

/** A source learned after the snapshot went out, such as the first measurement. */
export const fwaiLateConfigFields: Stream.Stream<FwaiConfigFieldsResolved> = Stream.unwrap(
  Effect.serviceOption(FwaiCliDownloadSource).pipe(
    Effect.map(
      Option.match({
        onNone: () => Stream.empty,
        onSome: (service) =>
          service.changes.pipe(
            Stream.map((source) => ({
              type: "fwaiConfigFieldsResolved" as const,
              fields: toFields(source, service.mirrorBase),
            })),
          ),
      }),
    ),
  ),
);

/** Folds a late source into the config a subscriber holds, resending it when it changed. */
export function fwaiApplyLateConfigFields<C extends ServerConfig>(
  current: C,
  event: FwaiConfigFieldsResolved,
): readonly [C, ReadonlyArray<ServerConfigStreamEvent>] {
  const value = event.fields.fwaiCliDownloadSource;
  const held = current.fwaiCliDownloadSource;
  if (
    value === undefined ||
    (held?.source === value.source && held.mirrorBase === value.mirrorBase)
  ) {
    return [current, []];
  }
  const next = { ...current, fwaiCliDownloadSource: value };
  return [next, [{ version: 1, type: "snapshot", config: next }]];
}
