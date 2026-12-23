import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  ClientServerSettingsPatch,
  diffServerSettingsWire,
  EMPTY_FWAI_CLIENT_PREFERENCES_PUSH,
  FWAI_CLIENT_PREFERENCES_RPC_SCOPES,
  FWAI_CLIENT_PREFERENCES_WS_METHODS,
  type AuthAccountPrincipal,
  type FwaiClientPreferencesReport,
  ThreadShareId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { RPC_REQUIRED_SCOPES } from "../../auth/RpcAuthorization.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ThreadAccessPolicy from "../../threadShare/ThreadAccessPolicy.ts";
import * as FwaiWsHandlers from "../ws/FwaiWsHandlers.ts";
import * as FwaiClientPreferences from "./FwaiClientPreferences.ts";

const layer = FwaiClientPreferences.layer.pipe(Layer.provideMerge(ServerSettings.layerTest()));

const decodeClientPatch = Schema.decodeUnknownSync(ClientServerSettingsPatch);

const owner: AuthAccountPrincipal = { accountId: "user-alice", organization: null };
const collaborator: AuthAccountPrincipal = {
  accountId: "user-bob",
  organization: { id: "org-1", role: "member", projectIds: ["prj-a"] },
  shareIds: [ThreadShareId.make("share:any")],
};

const phone: FwaiClientPreferencesReport = {
  clientId: "phone-1",
  kind: "mobile",
  name: "iPhone",
  mobilePreferences: { themeMode: "dark" },
};

const connectWith = (principal: AuthAccountPrincipal) =>
  Effect.gen(function* () {
    const service = yield* FwaiClientPreferences.FwaiClientPreferences;
    const scope = yield* Scope.make();
    const connection = yield* service
      .connect({ principal, sessionId: AuthSessionId.make("session-1") })
      .pipe(Scope.provide(scope));
    return { connection, close: Scope.close(scope, Exit.void) };
  });

describe("FwaiClientPreferences", () => {
  it.effect(
    "stamps each pushed key, keeps earlier keys' times, and re-stamps a repeated value",
    () =>
      Effect.gen(function* () {
        const service = yield* FwaiClientPreferences.FwaiClientPreferences;
        yield* TestClock.adjust("1 second");
        const first = yield* service.push({ clientSettings: { wordWrap: true } });
        const firstAt = first.clientSettings.wordWrap?.setAt ?? "";
        assert.deepStrictEqual(first.clientSettings.wordWrap?.value, true);

        // Same millisecond: still strictly later, so clients that adopted the first adopt this one.
        const second = yield* service.push({
          clientSettings: { wordWrap: true },
          mobilePreferences: { themeMode: "dark" },
        });
        const secondAt = second.clientSettings.wordWrap?.setAt ?? "";
        assert.isTrue(secondAt > firstAt);
        assert.strictEqual(second.mobilePreferences.themeMode?.setAt, secondAt);

        yield* TestClock.adjust("1 second");
        const third = yield* service.push({
          webPreferences: { "t3code:typography-advanced": true },
        });
        assert.strictEqual(third.clientSettings.wordWrap?.setAt, secondAt);
        assert.isTrue((third.webPreferences["t3code:typography-advanced"]?.setAt ?? "") > secondAt);
        assert.deepStrictEqual(yield* service.pushed, third);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses keys a push cannot set and values a client setting rejects", () =>
    Effect.gen(function* () {
      const service = yield* FwaiClientPreferences.FwaiClientPreferences;
      for (const input of [
        { clientSettings: { wordWrap: "yes" } },
        // The legacy stored form decodes, but clients hold the mode.
        { clientSettings: { confirmQuit: true } },
        { clientSettings: { sidebarRowLayout: {} } },
        { webPreferences: { "t3code:cloud-auth": "token" } },
        { mobilePreferences: { workspaceSelections: {} } },
      ]) {
        const exit = yield* Effect.exit(service.push(input));
        assert.isTrue(Exit.isFailure(exit), JSON.stringify(input));
      }
      assert.deepStrictEqual((yield* service.pushed).clientSettings, {});
      const accepted = yield* service.push({ clientSettings: { confirmQuit: "hold" } });
      assert.strictEqual(accepted.clientSettings.confirmQuit?.value, "hold");
      // What the client preference and privacy tools push through this channel.
      const downstream = yield* service.push({
        webPreferences: {
          "t3code:themes:v1": [],
          "t3code:ui-state:v1#projectOrder": ["project-a"],
          "t3.issues.savedViews": [],
          "t3code:voice-cleanup-grant:v1": null,
          "t3code.diffHideTestFiles": true,
        },
        mobilePreferences: { issueSavedViews: [], modelFavorites: [], microphones: [] },
      });
      assert.deepStrictEqual(Object.keys(downstream.mobilePreferences).length, 3);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("replaces a pushed value whole, so an object can be cleared and a union switched", () =>
    Effect.gen(function* () {
      const service = yield* FwaiClientPreferences.FwaiClientPreferences;
      yield* service.push({
        clientSettings: {
          threadDetailsItems: { usage: true },
          snapShotShortcut: {
            key: "s",
            metaKey: true,
            ctrlKey: false,
            shiftKey: false,
            altKey: false,
            modKey: false,
          },
        },
      });
      const cleared = yield* service.push({
        clientSettings: {
          threadDetailsItems: {},
          snapShotShortcut: { kind: "both-shift-keys" },
        },
      });
      assert.deepStrictEqual(cleared.clientSettings.threadDetailsItems?.value, {});
      assert.deepStrictEqual(cleared.clientSettings.snapShotShortcut?.value, {
        kind: "both-shift-keys",
      });
      assert.deepStrictEqual(yield* service.pushed, cleared);
    }).pipe(Effect.provide(layer)),
  );

  it("cannot be written through a client's settings patch", () => {
    const decoded = decodeClientPatch({
      wordWrap: true,
      fwaiClientPreferences: {
        clientSettings: { wordWrap: { value: "yes", setAt: "9999-12-31T00:00:00.000Z" } },
      },
    });
    assert.isFalse("fwaiClientPreferences" in decoded);
  });

  it.effect("sends a collaborator's connection none of the owner's pushes", () =>
    Effect.gen(function* () {
      const service = yield* FwaiClientPreferences.FwaiClientPreferences;
      const settings = yield* ServerSettings.ServerSettingsService;
      const before = yield* settings.getSettings;
      yield* service.push({ clientSettings: { wordWrap: true } });
      const after = yield* settings.getSettings;
      const capabilities = { secretReferences: true, httpUsageLimitSources: true };
      // The same settings client ws.ts builds for each connection and every settings path uses.
      const redact = (principal: AuthAccountPrincipal, current: typeof after) =>
        ServerSettings.redactServerSettingsForClient(
          current,
          FwaiWsHandlers.settingsClient(capabilities, { principal }),
        );

      assert.deepStrictEqual(
        redact(collaborator, after).fwaiClientPreferences,
        EMPTY_FWAI_CLIENT_PREFERENCES_PUSH,
      );
      // A sparse settingsUpdated carries no change either.
      const patch = diffServerSettingsWire(
        redact(collaborator, before),
        redact(collaborator, after),
      );
      assert.isFalse("fwaiClientPreferences" in patch.set);
      assert.deepStrictEqual(
        redact(owner, after).fwaiClientPreferences.clientSettings.wordWrap?.value,
        true,
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps reports per client until the connection closes", () =>
    Effect.gen(function* () {
      const service = yield* FwaiClientPreferences.FwaiClientPreferences;
      const first = yield* connectWith(owner);
      yield* first.connection.report(phone);
      const laptop = yield* connectWith(owner);
      yield* laptop.connection.report({ clientId: "laptop-1", kind: "desktop", name: "Mac" });
      assert.deepStrictEqual(
        (yield* service.reported).map((report) => report.clientId).toSorted(),
        ["laptop-1", "phone-1"],
      );

      // The phone reconnects before its old connection is noticed gone; closing that keeps the new.
      const second = yield* connectWith(owner);
      yield* second.connection.report({ ...phone, mobilePreferences: { themeMode: "light" } });
      yield* first.close;
      const reports = yield* service.reported;
      assert.deepStrictEqual(
        reports.find((report) => report.clientId === "phone-1")?.mobilePreferences,
        { themeMode: "light" },
      );

      yield* second.close;
      yield* laptop.close;
      assert.deepStrictEqual(yield* service.reported, []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses a collaborator's report", () =>
    Effect.gen(function* () {
      const service = yield* FwaiClientPreferences.FwaiClientPreferences;
      const shared = yield* connectWith(collaborator);
      const exit = yield* Effect.exit(shared.connection.report(phone));
      assert.isTrue(Exit.isFailure(exit));
      assert.deepStrictEqual(yield* service.reported, []);
    }).pipe(Effect.provide(layer)),
  );
});

const layerPolicy = ThreadAccessPolicy.layer.pipe(
  Layer.provide(Layer.merge(ProjectStore.layer, ProjectionStore.layer)),
  Layer.provide(Layer.merge(SqlitePersistence.layerMemory, NodeCrypto.layerDigest)),
);

describe("client preferences RPCs", () => {
  it.effect("refuse collaborators, let the owner through, and need their scope", () =>
    Effect.gen(function* () {
      const policy = yield* ThreadAccessPolicy.ThreadAccessPolicy;
      for (const method of Object.values(FWAI_CLIENT_PREFERENCES_WS_METHODS)) {
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(policy.authorizeCall(collaborator, method, phone))),
        );
        assert.isTrue(
          Exit.isSuccess(yield* Effect.exit(policy.authorizeCall(owner, method, phone))),
        );
        assert.strictEqual(RPC_REQUIRED_SCOPES[method], FWAI_CLIENT_PREFERENCES_RPC_SCOPES[method]);
      }
    }).pipe(Effect.provide(layerPolicy)),
  );
});
