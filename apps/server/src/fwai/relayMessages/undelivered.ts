import {
  RelayUndeliveredMessage,
  type RelayUndeliveredBody,
} from "@t3tools/contracts/fwai/relayApi";
import * as Effect from "effect/Effect";

import { fwaiServerFeatureOpen } from "../fwaiFeatureGate.ts";
import { hintDesktopMessages } from "./hints/types.ts";
import { linkDesktopMessages } from "./link/types.ts";
import * as RelayMessageTypes from "./RelayMessageTypes.ts";
import { shareDesktopMessages } from "./share/types.ts";

// fwai: `relay.undelivered` is one public type, so this environment registers it once and hands
// each notice to the feature whose type prefix it names. Shares, links and vault hints come in
// here, each where its stage is open. A notice no route claims (the personal agent's, group
// AIs') is dropped, as when nothing registered the type; a feature that needs them adds a route.

/** A feature's notices that an event it sent could not be delivered. */
export interface DesktopUndeliveredRoute {
  /** The feature's type prefix, e.g. `link.`. */
  readonly prefix: string;
  /** Runs inside the channel's SQLite transaction: write a marker or signal, nothing more. */
  readonly onUndelivered: (
    notice: RelayUndeliveredBody,
  ) => Effect.Effect<void, RelayMessageTypes.DesktopMessageCallbackError>;
}

/** What one feature registers on the channel. */
export interface DesktopFeatureMessages {
  readonly types: ReadonlyArray<RelayMessageTypes.DesktopMessageHandling<unknown>>;
  readonly undelivered: ReadonlyArray<DesktopUndeliveredRoute>;
}

/** The features' types, plus `relay.undelivered` once when any of them routes its notices. */
export const withUndelivered = (
  features: ReadonlyArray<DesktopFeatureMessages>,
): ReadonlyArray<RelayMessageTypes.DesktopMessageHandling<unknown>> => {
  const routes = features.flatMap((feature) => feature.undelivered);
  for (const [index, route] of routes.entries()) {
    const overlap = routes.find(
      (other, otherIndex) => otherIndex !== index && other.prefix.startsWith(route.prefix),
    );
    if (route.prefix.length === 0 || overlap !== undefined) {
      throw new Error(`Undelivered prefix "${route.prefix}" is empty or overlaps another`);
    }
  }
  const types = features.flatMap((feature) => feature.types);
  if (routes.length === 0) return types;
  return [
    ...types,
    RelayMessageTypes.handling({
      definition: RelayUndeliveredMessage,
      handle: (delivery) => {
        // The relay's own notice never names a sending environment.
        if (delivery.from !== undefined) return Effect.void;
        const route = routes.find((candidate) => delivery.body.type.startsWith(candidate.prefix));
        return route === undefined ? Effect.void : route.onUndelivered(delivery.body);
      },
    }),
  ];
};

const FEATURES = ["shareMessages", "linkMessages", "vaultMessages"] as const;

const registrations = {
  shareMessages: shareDesktopMessages,
  linkMessages: linkDesktopMessages,
  vaultMessages: hintDesktopMessages,
};

/** Shares, links and vault hints on the channel, each only where its stage is open. */
export const featureDesktopMessages = Effect.fn("RelayMessageChannel.featureDesktopMessages")(
  function* (
    features: Record<
      (typeof FEATURES)[number],
      Effect.Effect<DesktopFeatureMessages>
    > = registrations,
  ) {
    const open: Array<DesktopFeatureMessages> = [];
    for (const feature of FEATURES) {
      if (yield* fwaiServerFeatureOpen(feature)) open.push(yield* features[feature]);
    }
    return withUndelivered(open);
  },
);
