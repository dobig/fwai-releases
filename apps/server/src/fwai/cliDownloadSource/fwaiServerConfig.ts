import type { ServerConfig, ServerConfigStreamEvent } from "@t3tools/contracts";
import type { FwaiCliDownloadSourceKind } from "@t3tools/shared/fwaiCliDownloadSource";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { FwaiCliDownloadSource } from "./FwaiCliDownloadSource.ts";

type Fields = Pick<ServerConfig, "fwaiCliDownloadSource">;

const toFields = (source: Option.Option<FwaiCliDownloadSourceKind>, mirrorBase: string): Fields =>
  Option.match(source, {
    onNone: () => ({}),
    onSome: (kind) => ({ fwaiCliDownloadSource: { source: kind, mirrorBase } }),
  });

/** The server config's download source; clients show official commands until it is known. */
export const fwaiServerConfigFields: Effect.Effect<Fields> = Effect.serviceOption(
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
