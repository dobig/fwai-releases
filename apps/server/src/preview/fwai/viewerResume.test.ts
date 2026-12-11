import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { SessionControl } from "../SessionControl.ts";
import * as ViewerResume from "./viewerResume.ts";

const PHONE = { canOperate: true, resumeKey: "session-a:phone" };

interface FakeCdp {
  readonly name: string;
  detached: boolean;
}

interface FakeViewer {
  readonly id: string;
  requestedSize: { width: number; height: number } | null;
}

// Mirrors the ServerBrowser hooks around a tab an agent works in.
const setup = Effect.gen(function* () {
  const released: Array<string> = [];
  // Like a CDP session: input sent to a detached one fails, and the failure is swallowed.
  const resume = yield* ViewerResume.make(() => async (viewer: FakeViewer, cdp: FakeCdp) => {
    if (!cdp.detached) released.push(`${viewer.id}@${cdp.name}`);
  });
  const tab = { control: new SessionControl("agent"), cdp: { name: "tab", detached: false } };
  const viewers = new Map<string, FakeViewer>();
  // Each connection's own session, detached when its socket closes (ServerBrowser's finalizer).
  const sessions = new Map<string, FakeCdp>();
  const attach = (viewerId: string, input: { canOperate: boolean; resumeKey?: string }) => {
    const viewer = { id: viewerId, requestedSize: { width: 430, height: 785 } };
    viewers.set(viewerId, viewer);
    sessions.set(viewerId, { name: viewerId, detached: false });
    return resume.attach(tab, viewer, input);
  };
  const disconnect = (viewerId: string) =>
    Effect.promise(async () => {
      sessions.get(viewerId)!.detached = true;
      resume.detach(tab, viewerId);
      await tab.control.disconnect(viewerId);
      resume.controlChanged(tab);
    });
  const takeControl = (viewerId: string) =>
    Effect.promise(async () => {
      await tab.control.take(viewerId);
      resume.controlChanged(tab);
    });
  const releaseControl = (viewerId: string) =>
    Effect.promise(async () => {
      await tab.control.release(viewerId);
      resume.controlChanged(tab);
    });
  const agentTurn = (read: boolean) =>
    Effect.promise(() => resume.agentTurn(tab, read, Number.MAX_SAFE_INTEGER)).pipe(
      Effect.forkChild,
    );
  const phoneDrops = Effect.gen(function* () {
    yield* attach("phone-1", PHONE);
    yield* takeControl("phone-1");
    yield* disconnect("phone-1");
    assert.strictEqual(tab.control.controller, null);
  });
  return {
    tab,
    resume,
    released,
    viewers,
    attach,
    disconnect,
    takeControl,
    releaseControl,
    agentTurn,
    phoneDrops,
  };
});

it.effect("a viewer that reconnects within the grace period takes its control back", () =>
  Effect.gen(function* () {
    const { tab, attach, phoneDrops } = yield* setup;
    yield* phoneDrops;

    yield* TestClock.adjust("9 seconds");
    assert.isTrue(yield* attach("phone-2", PHONE));
    assert.strictEqual(tab.control.controller, "phone-2");
  }),
);

it.effect("a new connection takes control from the one its client left before it closes", () =>
  Effect.gen(function* () {
    const { tab, released, viewers, attach, disconnect, takeControl } = yield* setup;
    yield* attach("phone-1", PHONE);
    yield* takeControl("phone-1");
    // An input of phone-1's is still running, so the handover's release waits behind it.
    const running = Promise.withResolvers<void>();
    const input = tab.control.human("phone-1", () => running.promise);

    const handover = yield* attach("phone-2", PHONE).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    assert.strictEqual(tab.control.controller, "phone-2");
    // phone-1's socket closes, and its own CDP session with it, before the release drains.
    yield* disconnect("phone-1");
    running.resolve();
    yield* Effect.promise(() => input);
    assert.isTrue(yield* Fiber.join(handover));

    assert.deepStrictEqual(released, ["phone-1@tab"]);
    assert.isNull(viewers.get("phone-1")!.requestedSize);
    assert.strictEqual(tab.control.controller, "phone-2");
  }),
);

it.effect("control is not held past the grace period", () =>
  Effect.gen(function* () {
    const { tab, attach, phoneDrops } = yield* setup;
    yield* phoneDrops;

    yield* TestClock.adjust("10 seconds");
    assert.isFalse(yield* attach("phone-2", PHONE));
    assert.strictEqual(tab.control.controller, null);
  }),
);

it.effect("another viewer can take control during the grace period and keeps it", () =>
  Effect.gen(function* () {
    const { tab, attach, takeControl, phoneDrops } = yield* setup;
    yield* phoneDrops;

    yield* takeControl("laptop");
    assert.isFalse(yield* attach("phone-2", PHONE));
    assert.strictEqual(tab.control.controller, "laptop");
  }),
);

it.effect("a takeover ends the hold: waiting agent actions go on, the phone does not reclaim", () =>
  Effect.gen(function* () {
    const { tab, attach, takeControl, releaseControl, agentTurn, phoneDrops } = yield* setup;
    yield* phoneDrops;
    const action = yield* agentTurn(false);

    yield* takeControl("laptop");
    yield* releaseControl("laptop");
    yield* Fiber.join(action);

    assert.isFalse(yield* attach("phone-2", PHONE));
    assert.strictEqual(tab.control.controller, null);
  }),
);

it.effect("closing the tab ends the hold", () =>
  Effect.gen(function* () {
    const { tab, resume, agentTurn, phoneDrops } = yield* setup;
    yield* phoneDrops;
    const action = yield* agentTurn(false);

    yield* Effect.promise(() => tab.control.close());
    resume.controlChanged(tab);
    yield* Fiber.join(action);
  }),
);

it.effect("a viewer without operate access, or another session, cannot claim held control", () =>
  Effect.gen(function* () {
    const { tab, attach, phoneDrops } = yield* setup;
    yield* phoneDrops;

    // Both are kept from an automatic grant while the control is held.
    assert.isTrue(yield* attach("reader", { ...PHONE, canOperate: false }));
    assert.isTrue(yield* attach("other", { canOperate: true, resumeKey: "session-b:phone" }));
    assert.strictEqual(tab.control.controller, null);

    yield* attach("phone-2", PHONE);
    assert.strictEqual(tab.control.controller, "phone-2");
  }),
);

it.effect("agent actions wait while control is held and run once the grace period ends", () =>
  Effect.gen(function* () {
    const { tab, agentTurn, phoneDrops } = yield* setup;
    yield* phoneDrops;

    const read = yield* agentTurn(true);
    const action = yield* agentTurn(false);
    yield* Fiber.join(read);
    yield* TestClock.adjust("9 seconds");
    assert.isUndefined(action.pollUnsafe());

    yield* TestClock.adjust("1 second");
    yield* Fiber.join(action);
    assert.strictEqual(
      yield* Effect.promise(() => tab.control.agent("agent", async () => "acted")),
      "acted",
    );
  }),
);

it.effect("an agent action waiting on held control meets the viewer that took it back", () =>
  Effect.gen(function* () {
    const { tab, attach, agentTurn, phoneDrops } = yield* setup;
    yield* phoneDrops;

    const action = yield* agentTurn(false);
    yield* attach("phone-2", PHONE);
    yield* Fiber.join(action);
    const refused = yield* Effect.promise(() =>
      tab.control.agent("agent", async () => "acted").catch((error: unknown) => error),
    );
    assert.propertyVal(refused, "reason", "humanControl");
  }),
);
