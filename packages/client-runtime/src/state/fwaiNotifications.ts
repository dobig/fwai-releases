// fwai: the notification center (dobig/fwai_code#473). It lives in the account's cloud
// environment: every computer reports there, and desktop, web and phone read every computer's
// items from it. Read and cleared marks are kept there too, so they follow the owner across devices.
import {
  FWAI_NOTIFICATION_SUBJECT_TYPES,
  type EnvironmentId,
  type FwaiLocalDeviceId,
  type FwaiNotificationCenterSnapshot,
  type FwaiNotificationComputer,
  type FwaiNotificationEntry,
  type FwaiNotificationRef,
  type FwaiNotificationSubscribeInput,
  WS_METHODS,
} from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/**
 * What every client subscribes with: the subjects it reads, so the cloud can keep newer ones from
 * clients that would not. Pass this one object, so each environment keeps one subscription.
 */
export const FWAI_NOTIFICATION_SUBSCRIBE_INPUT: FwaiNotificationSubscribeInput = {
  subjects: FWAI_NOTIFICATION_SUBJECT_TYPES,
};

export function createFwaiNotificationAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  return {
    /** An environment's notification center; `cloud: false` everywhere but a cloud environment. */
    center: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:fwai-notifications:center",
      tag: WS_METHODS.notificationsSubscribe,
    }),
    markRead: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fwai-notifications:mark-read",
      tag: WS_METHODS.notificationsMarkRead,
    }),
    clear: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fwai-notifications:clear",
      tag: WS_METHODS.notificationsClear,
    }),
    /** "Delete in the cloud too" and "Bring the files back", carried out by the item's computer. */
    act: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fwai-notifications:act",
      tag: WS_METHODS.notificationsAct,
    }),
  };
}

/** One of the client's own environments, and its notification center once it answered. */
export interface FwaiNotificationSource {
  readonly environmentId: EnvironmentId;
  /** Null until it answers, and when it cannot (an older or upstream server). */
  readonly snapshot: FwaiNotificationCenterSnapshot | null;
}

/** What the bell or Inbox says when it lists nothing. */
export type FwaiNotificationEmptyReason =
  | "loading"
  /** None of the client's environments is a cloud environment. */
  | "no-cloud-environment"
  /** The cloud environment knows no computer that syncs a folder with it. */
  | "no-cloud-sync"
  | "nothing";

export interface FwaiNotificationCenterView {
  /** The cloud environment the items come from, and where marks and actions go. */
  readonly environmentId: EnvironmentId | null;
  /** Action items first, then newest first. */
  readonly items: ReadonlyArray<FwaiNotificationEntry>;
  readonly computers: ReadonlyMap<FwaiLocalDeviceId, FwaiNotificationComputer>;
  readonly empty: FwaiNotificationEmptyReason | null;
}

const byAttention = (left: FwaiNotificationEntry, right: FwaiNotificationEntry) =>
  left.kind !== right.kind ? (left.kind === "action" ? -1 : 1) : right.at.localeCompare(left.at);

/**
 * The center a client shows: its account's cloud environment, the first of its environments that
 * says it is one. An account has one cloud environment; the others answer `cloud: false`.
 */
export function fwaiNotificationCenterView(
  sources: ReadonlyArray<FwaiNotificationSource>,
): FwaiNotificationCenterView {
  const cloud = sources.find((source) => source.snapshot?.cloud === true);
  if (cloud?.snapshot == null) {
    const waiting = sources.some((source) => source.snapshot === null);
    return {
      environmentId: null,
      items: [],
      computers: new Map(),
      empty: waiting && sources.length > 0 ? "loading" : "no-cloud-environment",
    };
  }
  const { snapshot } = cloud;
  const items = [...snapshot.items].sort(byAttention);
  return {
    environmentId: cloud.environmentId,
    items,
    computers: new Map(snapshot.computers.map((computer) => [computer.deviceId, computer])),
    empty:
      items.length > 0
        ? null
        : snapshot.computers.some((computer) => computer.syncing)
          ? "nothing"
          : "no-cloud-sync",
  };
}

export const isUnread = (entry: FwaiNotificationEntry): boolean =>
  entry.kind === "info" && !entry.read;

/** What the badge counts: every action item and every unread info item. */
export const notificationBadgeCount = (items: ReadonlyArray<FwaiNotificationEntry>): number =>
  items.filter((entry) => entry.kind === "action" || isUnread(entry)).length;

export const notificationRef = (entry: FwaiNotificationEntry): FwaiNotificationRef => ({
  deviceId: entry.deviceId,
  id: entry.id,
});

/** Opening the list reads the info items it showed. */
export const unreadRefs = (items: ReadonlyArray<FwaiNotificationEntry>) =>
  items.filter(isUnread).map(notificationRef);

/** Every info item listed, for "Clear all". */
export const infoRefs = (items: ReadonlyArray<FwaiNotificationEntry>) =>
  items.filter((entry) => entry.kind === "info").map(notificationRef);
