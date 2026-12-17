// fwai: the cloud environment's notification center: what computers report (replaced, appended,
// pruned), the owner's marks, who may see and act, and actions forwarded to a computer.
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  FWAI_NOTIFICATION_INFO_LIMIT,
  FwaiLocalDeviceId,
  type FwaiLocalDeviceRef,
  type FwaiNotificationCenterSnapshot,
  type FwaiNotificationDeviceReport,
  type FwaiNotificationItem,
  type FwaiNotificationServerMessage,
  ThreadShareId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as FwaiNotificationCenter from "./FwaiNotificationCenter.ts";

const windowsId = FwaiLocalDeviceId.make("0f8fad5b-d9cb-469f-a165-70867728950e");
const macId = FwaiLocalDeviceId.make("7c9e6679-7425-40de-944b-e07fc1f90ae7");
const windows: FwaiLocalDeviceRef = {
  deviceId: windowsId,
  name: "windows-exp",
  environmentId: EnvironmentId.make("windows-local-env"),
};
const mac: FwaiLocalDeviceRef = { deviceId: macId, name: "dobigthing" };

const windowsSession = { sessionId: AuthSessionId.make("session-windows") };
const macSession = { sessionId: AuthSessionId.make("session-mac") };
const phone = { sessionId: AuthSessionId.make("session-phone") };
const collaborator = {
  sessionId: AuthSessionId.make("session-bob"),
  principal: {
    accountId: "user-bob",
    organization: null,
    shareIds: [ThreadShareId.make("share:account:user-bob")],
  },
};

const NOW = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-15T12:00:00.000Z"));
const recent = (minutesAgo: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(NOW - minutesAgo * 60_000));

const held = (since: string): FwaiNotificationItem => ({
  id: `sync-hold:bindingone:${since}`,
  kind: "action",
  at: since,
  subject: {
    type: "sync-deletions-held",
    bindingId: "bindingone",
    folder: "app",
    deletions: 40,
    total: 60,
  },
});
const conflict = (id: string, at: string): FwaiNotificationItem => ({
  id: `sync-event:${id}`,
  kind: "info",
  at,
  subject: {
    type: "sync-conflict-resolved",
    bindingId: "bindingone",
    folder: "app",
    path: "notes.md",
    savedAs: null,
  },
});

const report = (
  actions: ReadonlyArray<FwaiNotificationItem>,
  info: ReadonlyArray<FwaiNotificationItem> = [],
): FwaiNotificationDeviceReport => ({ syncing: true, actions, info });

const layer = Layer.merge(SqlitePersistence.layerMemory, SecureRandom.layerWebCrypto);

/** Serves a computer until `drop`; its messages after `ready` land in a queue. */
const serve = Effect.fn("serve")(function* (
  center: FwaiNotificationCenter.FwaiNotificationCenter["Service"],
  device: FwaiLocalDeviceRef,
  caller: FwaiNotificationCenter.NotificationCaller,
) {
  const received = yield* Queue.unbounded<FwaiNotificationServerMessage>();
  const fiber = yield* center.serve(caller, { device }).pipe(
    Stream.runForEach((message) => Queue.offer(received, message)),
    Effect.forkChild,
  );
  assert.deepStrictEqual(yield* Queue.take(received), { type: "ready" });
  return { received, drop: Fiber.interrupt(fiber) };
});

const items = (snapshot: FwaiNotificationCenterSnapshot) =>
  snapshot.items.map((entry) => `${entry.deviceId === macId ? "mac" : "win"}:${entry.id}`);

describe("FwaiNotificationCenter", () => {
  it.effect("replaces a computer's action items and adds its info items once each", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const center = yield* FwaiNotificationCenter.make({ cloud: true });
      yield* serve(center, windows, windowsSession);
      const since = recent(5);
      yield* center.report(windowsSession, report([held(since)], [conflict("e1", recent(10))]));
      yield* center.report(windowsSession, report([held(since)], [conflict("e1", recent(10))]));
      let snapshot = yield* center.snapshot(phone);
      assert.deepStrictEqual(items(snapshot), [
        `win:sync-hold:bindingone:${since}`,
        "win:sync-event:e1",
      ]);
      assert.deepStrictEqual(
        snapshot.computers.map(({ name, online, syncing }) => ({ name, online, syncing })),
        [{ name: "windows-exp", online: true, syncing: true }],
      );

      // The hold cleared: its item leaves; the info item stays.
      yield* center.report(windowsSession, report([], [conflict("e2", recent(1))]));
      snapshot = yield* center.snapshot(phone);
      assert.deepStrictEqual(items(snapshot), ["win:sync-event:e2", "win:sync-event:e1"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps each computer's items apart and labels them", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const center = yield* FwaiNotificationCenter.make({ cloud: true });
      const win = yield* serve(center, windows, windowsSession);
      yield* serve(center, mac, macSession);
      const since = recent(5);
      yield* center.report(windowsSession, report([held(since)]));
      yield* center.report(macSession, report([held(since)]));
      // The mac's report never touches the Windows PC's items.
      yield* center.report(macSession, report([]));
      yield* win.drop;
      const snapshot = yield* center.snapshot(phone);
      assert.deepStrictEqual(items(snapshot), [`win:sync-hold:bindingone:${since}`]);
      const byName = Object.fromEntries(snapshot.computers.map((c) => [c.name, c.online]));
      assert.deepStrictEqual(byName, { "windows-exp": false, dobigthing: true });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses reports from a session that serves no computer", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const center = yield* FwaiNotificationCenter.make({ cloud: true });
      const refused = yield* Effect.flip(center.report(phone, report([held(recent(1))])));
      assert.strictEqual(refused.code, "not_found");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps the owner's marks, and a backfill brings no cleared item back", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const center = yield* FwaiNotificationCenter.make({ cloud: true });
      yield* serve(center, windows, windowsSession);
      const info = [conflict("e1", recent(10)), conflict("e2", recent(9))];
      const hold = held(recent(5));
      yield* center.report(windowsSession, report([hold], info));
      const ref = (id: string) => ({ deviceId: windowsId, id });

      yield* center.markRead(phone, { items: [ref("sync-event:e1"), ref(hold.id)] });
      let snapshot = yield* center.snapshot(macSession);
      assert.deepStrictEqual(
        snapshot.items.map((entry) => [entry.id, entry.read]),
        [
          [hold.id, false],
          ["sync-event:e2", false],
          ["sync-event:e1", true],
        ],
      );

      // Clearing an action item does nothing; clearing info hides it, also after a backfill.
      yield* center.clear(phone, { items: [ref(hold.id), ref("sync-event:e2")] });
      yield* center.report(windowsSession, report([hold], info));
      snapshot = yield* center.snapshot(phone);
      assert.deepStrictEqual(
        snapshot.items.map((entry) => entry.id),
        [hold.id, "sync-event:e1"],
      );
      assert.strictEqual(snapshot.items[0]!.kind, "action");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("drops info items past the cap and the retention, and does not take them again", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const center = yield* FwaiNotificationCenter.make({ cloud: true });
      yield* serve(center, windows, windowsSession);
      const many = Array.from({ length: FWAI_NOTIFICATION_INFO_LIMIT }, (_, index) =>
        conflict(`n${index}`, recent(100 + index)),
      );
      const old = conflict("old", recent(31 * 24 * 60));
      yield* center.report(windowsSession, report([], [...many, old]));
      let snapshot = yield* center.snapshot(phone);
      assert.strictEqual(snapshot.items.length, FWAI_NOTIFICATION_INFO_LIMIT);
      assert.isFalse(snapshot.items.some((entry) => entry.id === "sync-event:old"));

      // One newer item pushes the oldest out; the backfill of the same list does not restore it.
      const newest = conflict("newest", recent(1));
      yield* center.report(windowsSession, report([], [newest, ...many.slice(0, -1)]));
      yield* center.report(windowsSession, report([], many));
      snapshot = yield* center.snapshot(phone);
      assert.strictEqual(snapshot.items.length, FWAI_NOTIFICATION_INFO_LIMIT);
      assert.strictEqual(snapshot.items[0]!.id, "sync-event:newest");
      assert.isFalse(snapshot.items.some((entry) => entry.id === many.at(-1)!.id));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("forwards an action to the item's computer and returns its answer", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const center = yield* FwaiNotificationCenter.make({ cloud: true });
      const win = yield* serve(center, windows, windowsSession);
      const item = held(recent(5));
      yield* center.report(windowsSession, report([item]));

      const acting = yield* center
        .act(phone, { deviceId: windowsId, id: item.id, action: "discardDeletions" })
        .pipe(Effect.forkChild);
      const message = yield* Queue.take(win.received);
      assert.strictEqual(message.type, "act");
      if (message.type !== "act") return;
      assert.strictEqual(message.action, "discardDeletions");
      assert.strictEqual(message.bindingId, "bindingone");
      // Another session's answer is dropped.
      yield* center.answer(macSession, { requestId: message.requestId, error: "nope" });
      yield* center.answer(windowsSession, { requestId: message.requestId, error: null });
      yield* Fiber.join(acting);

      const failing = yield* center
        .act(phone, { deviceId: windowsId, id: item.id, action: "confirmDeletions" })
        .pipe(Effect.flip, Effect.forkChild);
      const second = yield* Queue.take(win.received);
      if (second.type !== "act") return assert.fail("expected an action");
      yield* center.answer(windowsSession, { requestId: second.requestId, error: "disk full" });
      const failure = yield* Fiber.join(failing);
      assert.strictEqual(failure.code, "failed");
      assert.strictEqual(failure.message, "disk full");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("fails an action at once while its computer is offline, or when it drops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const center = yield* FwaiNotificationCenter.make({ cloud: true });
      const win = yield* serve(center, windows, windowsSession);
      const item = held(recent(5));
      yield* center.report(windowsSession, report([item]));

      const waiting = yield* center
        .act(phone, { deviceId: windowsId, id: item.id, action: "confirmDeletions" })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Queue.take(win.received);
      yield* win.drop;
      assert.strictEqual((yield* Fiber.join(waiting)).code, "offline");

      const offline = yield* Effect.flip(
        center.act(phone, { deviceId: windowsId, id: item.id, action: "confirmDeletions" }),
      );
      assert.strictEqual(offline.code, "offline");
      assert.include(offline.message, "windows-exp");

      const missing = yield* Effect.flip(
        center.act(phone, { deviceId: windowsId, id: "nothing", action: "confirmDeletions" }),
      );
      assert.strictEqual(missing.code, "not_found");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses collaborators everything", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const center = yield* FwaiNotificationCenter.make({ cloud: true });
      yield* serve(center, windows, windowsSession);
      const item = held(recent(5));
      yield* center.report(windowsSession, report([item]));
      const refusals = [
        yield* Effect.flip(center.snapshot(collaborator)),
        yield* Effect.flip(Stream.runHead(center.subscribe(collaborator))),
        yield* Effect.flip(center.markRead(collaborator, { items: [] })),
        yield* Effect.flip(center.clear(collaborator, { items: [] })),
        yield* Effect.flip(
          center.act(collaborator, {
            deviceId: windowsId,
            id: item.id,
            action: "confirmDeletions",
          }),
        ),
        yield* Effect.flip(Stream.runDrain(center.serve(collaborator, { device: mac }))),
      ];
      assert.deepStrictEqual(
        refusals.map((error) => error.code),
        refusals.map(() => "not_owner"),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("tells clients a local environment is no cloud environment", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const center = yield* FwaiNotificationCenter.make({ cloud: false });
      const first = yield* Stream.runHead(center.subscribe(phone));
      assert.deepStrictEqual(first._tag === "Some" ? first.value : null, {
        cloud: false,
        computers: [],
        items: [],
      });
      const refused = yield* Effect.flip(
        Stream.runDrain(center.serve(windowsSession, { device: windows })),
      );
      assert.strictEqual(refused.code, "unavailable");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("offers each new action item to the push seam once", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const center = yield* FwaiNotificationCenter.make({ cloud: true });
      const seen = yield* Queue.unbounded<string>();
      yield* center.newActionItems.pipe(
        Stream.runForEach((entry) => Queue.offer(seen, `${entry.computer.name}:${entry.item.id}`)),
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* serve(center, windows, windowsSession);
      const item = held(recent(5));
      yield* center.report(windowsSession, report([item]));
      yield* center.report(windowsSession, report([item]));
      yield* center.report(windowsSession, report([]));
      assert.strictEqual(yield* Queue.take(seen), `windows-exp:${item.id}`);
      assert.strictEqual(yield* Queue.size(seen), 0);
    }).pipe(Effect.provide(layer)),
  );
});
