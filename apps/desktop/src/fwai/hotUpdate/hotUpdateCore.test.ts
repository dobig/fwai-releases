import * as NodeServices from "@effect/platform-node/NodeServices";
import type { FwaiDesktopHotUpdateState } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  bundleFiles,
  fakeSiteLayer,
  type FakeSite,
  fullDiskLayer,
  makeFakeSite,
  makeRelease,
  publish,
  rollbackRelease,
  RUNTIME,
  signedAt,
  signedAtTime,
  signResponse,
  testChain,
  type TestSigner,
  text,
} from "./hotUpdate.testkit.ts";
import { makeHotUpdateCore } from "./hotUpdateCore.ts";
import {
  confirmRecord,
  emptyRecord,
  type HotUpdateRecord,
  readActiveId,
  readRecord,
} from "./hotUpdateRecord.ts";
import { verifyInstalledBundle } from "./hotUpdateVerify.ts";
import type { FwaiActiveRuntime } from "./FwaiRuntimeBundle.ts";

const PACKAGE = { version: "1.0.0", fingerprint: RUNTIME, commit: "pkg" };
const BUILTIN: FwaiActiveRuntime = { _tag: "Builtin", reason: "test" };

const release = (id: string, seconds: number, signer: TestSigner = testChain().desktop) =>
  makeRelease({ id, createdAt: signedAt(seconds), files: bundleFiles(id), signer });

/** The package ships every file of release `u0`, so an update downloads only what differs. */
const setup = Effect.fn("setup")(function* (input: {
  readonly site: FakeSite;
  readonly manualOnly?: boolean;
  readonly record?: (record: HotUpdateRecord) => HotUpdateRecord;
  readonly active?: FwaiActiveRuntime;
  readonly fullDisk?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  // The certificates are checked at the clock's time; the test clock starts in 1970.
  yield* TestClock.setTime(DateTime.toEpochMillis(signedAtTime(60)));
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-hot-update-" });
  const builtinRoot = `${root}/app`;
  for (const file of bundleFiles("u0")) {
    yield* fs.makeDirectory(`${builtinRoot}/${file.path.slice(0, file.path.lastIndexOf("/"))}`, {
      recursive: true,
    });
    yield* fs.writeFile(`${builtinRoot}/${file.path}`, file.bytes);
  }
  const runtimeDir = `${root}/desktop-runtime`;
  const published: Array<FwaiDesktopHotUpdateState> = [];
  const core = yield* makeHotUpdateCore({
    runtimeDir,
    rootPem: testChain().rootPem,
    package: PACKAGE,
    channel: "production",
    origin: "https://ota.test",
    builtinRoot,
    active: input.active ?? BUILTIN,
    record: (input.record ?? ((record) => record))(emptyRecord(PACKAGE)),
    manualOnly: Effect.succeed(input.manualOnly ?? false),
    publish: (state) => Effect.sync(() => published.push(state)),
  }).pipe(
    Effect.provide(
      input.fullDisk === true
        ? Layer.mergeAll(
            fakeSiteLayer(input.site),
            fullDiskLayer.pipe(Layer.provide(NodeServices.layer)),
          )
        : fakeSiteLayer(input.site),
    ),
  );
  const after = Effect.gen(function* () {
    return {
      state: yield* core.state,
      activeId: Option.getOrUndefined(yield* readActiveId(runtimeDir)),
      record: Option.getOrUndefined(yield* readRecord(runtimeDir)),
      entries: yield* fs.readDirectory(runtimeDir).pipe(Effect.orElseSucceed(() => [])),
    };
  });
  return { core, runtimeDir, published, after };
});

/** A check that must leave the app as it was: nothing installed, nothing switched. */
const assertKept = (result: {
  readonly state: FwaiDesktopHotUpdateState;
  readonly activeId: string | undefined;
  readonly entries: ReadonlyArray<string>;
}) => {
  assert.strictEqual(result.state.status, "error");
  assert.strictEqual(result.activeId, undefined);
  assert.deepStrictEqual(
    result.entries.filter((entry) => entry !== "downloads"),
    [],
    "nothing was installed",
  );
};

const resign = (manifest: unknown) => signResponse(JSON.stringify(manifest), testChain().desktop);

describe("hot update check and download", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("installs a signed update for the next launch, downloading only what changed", () =>
      Effect.gen(function* () {
        const site = makeFakeSite();
        const u1 = release("u1", 1);
        publish(site, u1);
        const { core, runtimeDir, after } = yield* setup({ site });
        yield* core.check;
        const result = yield* after;
        assert.strictEqual(result.state.status, "ready");
        assert.strictEqual(result.state.next?.commit, "commit-u1");
        assert.strictEqual(result.activeId, "u1");
        assert.deepStrictEqual(result.record?.pending, { id: "u1", launched: false });
        // The server's shared module and the wasm are the package's own: not downloaded.
        const downloaded = site.requests.filter((request) => request.path.startsWith("/assets/"));
        assert.strictEqual(downloaded.length, 2);
        const checked = yield* verifyInstalledBundle({
          root: `${runtimeDir}/u1`,
          id: "u1",
          rootPem: testChain().rootPem,
          channel: "production",
          runtimeVersion: RUNTIME,
        });
        assert.isTrue(checked.ok);
        const fs = yield* FileSystem.FileSystem;
        assert.strictEqual(
          yield* fs.readFileString(`${runtimeDir}/u1/apps/server/dist/bin.mjs`),
          "server u1\n",
        );
      }).pipe(Effect.scoped),
    );

    it.effect("takes an update a rotated certificate re-signed, and its launch accepts it", () =>
      Effect.gen(function* () {
        const site = makeFakeSite();
        // `rotate` keeps `createdAt` and signs with a certificate issued after it.
        publish(site, release("u1", -3600));
        const { core, runtimeDir, after } = yield* setup({ site });
        yield* core.check;
        const result = yield* after;
        assert.strictEqual(result.state.status, "ready");
        assert.strictEqual(result.activeId, "u1");
        const checked = yield* verifyInstalledBundle({
          root: `${runtimeDir}/u1`,
          id: "u1",
          rootPem: testChain().rootPem,
          channel: "production",
          runtimeVersion: RUNTIME,
        });
        assert.isTrue(checked.ok, checked.ok ? "" : checked.reason);
      }).pipe(Effect.scoped),
    );

    it.effect("never installs what its launch would refuse", () =>
      Effect.gen(function* () {
        const site = makeFakeSite();
        const u1 = release("u1", 1);
        publish(site, u1);
        site.manifest = resign({ ...u1.manifest, createdAt: "not a time" });
        const { core, after } = yield* setup({ site });
        yield* core.check;
        assertKept(yield* after);
        assert.isFalse(site.requests.some((request) => request.path.startsWith("/assets/")));
      }).pipe(Effect.scoped),
    );

    it.effect("refuses what is not a desktop update for this app and keeps what it runs", () =>
      Effect.gen(function* () {
        const chain = testChain();
        const good = release("u1", 1);
        const manifest = good.manifest as Extract<typeof good.manifest, { type: "update" }>;
        const parsed = JSON.parse(good.response) as { manifest: string };
        const cases: ReadonlyArray<readonly [string, string]> = [
          [
            "signature",
            JSON.stringify({ ...parsed, manifest: parsed.manifest.replace("u1", "u9") }),
          ],
          ["mobile certificate", release("u1", 1, chain.mobile).response],
          ["another root", release("u1", 1, chain.foreign).response],
          ["channel", resign({ ...manifest, channel: "preview" })],
          ["runtime", resign({ ...manifest, runtimeVersion: "b".repeat(64) })],
          [
            "path outside the bundle",
            resign({
              ...manifest,
              files: manifest.files.map((file, index) =>
                index === 0 ? { ...file, path: "apps/server/dist/../../../evil.mjs" } : file,
              ),
            }),
          ],
        ];
        for (const [label, response] of cases) {
          const site = makeFakeSite();
          publish(site, good);
          site.manifest = response;
          const { core, after } = yield* setup({ site });
          yield* core.check;
          const result = yield* after;
          assert.strictEqual(result.state.status, "error", label);
          assert.strictEqual(result.activeId, undefined, label);
        }
      }).pipe(Effect.scoped),
    );

    it.effect("refuses a file whose bytes are not the signed ones", () =>
      Effect.gen(function* () {
        const site = makeFakeSite();
        const u1 = release("u1", 1);
        publish(site, u1);
        const entry = u1.manifest.type === "update" ? u1.manifest.files[0] : undefined;
        assert(entry !== undefined);
        site.assets.set(entry.asset, text("server evil\n"));
        const { core, after } = yield* setup({ site });
        yield* core.check;
        assertKept(yield* after);
      }).pipe(Effect.scoped),
    );

    it.effect("continues an interrupted download where it stopped", () =>
      Effect.gen(function* () {
        const site = makeFakeSite();
        const u1 = makeRelease({
          id: "u1",
          createdAt: signedAt(1),
          files: [
            ...bundleFiles("u1"),
            { path: "apps/server/dist/large.mjs", bytes: text("large;".repeat(10_000)) },
          ],
          signer: testChain().desktop,
        });
        publish(site, u1);
        const large = u1.manifest.type === "update" ? u1.manifest.files.at(-1) : undefined;
        assert(large !== undefined);
        site.cutAfter.set(large.asset, 1000);
        const { core, after } = yield* setup({ site });
        yield* core.check;
        assertKept(yield* after);
        yield* core.check;
        const result = yield* after;
        assert.strictEqual(result.state.status, "ready");
        const resumed = site.requests.find(
          (request) => request.path === `/assets/${large.asset}` && request.range !== undefined,
        );
        assert.strictEqual(resumed?.range, "bytes=1000-");
      }).pipe(Effect.scoped),
    );

    it.effect("keeps what it runs when the disk is full", () =>
      Effect.gen(function* () {
        const site = makeFakeSite();
        publish(site, release("u1", 1));
        const { core, after, runtimeDir } = yield* setup({ site, fullDisk: true });
        yield* core.check;
        const result = yield* after;
        assertKept(result);
        assert.strictEqual(result.record, undefined, "the record was not touched");
        const fs = yield* FileSystem.FileSystem;
        assert.isFalse(yield* fs.exists(`${runtimeDir}/u1.staging`));
      }).pipe(Effect.scoped),
    );

    it.effect(
      "refuses a manifest older than the newest it took, and never retakes a failed id",
      () =>
        Effect.gen(function* () {
          const site = makeFakeSite();
          publish(site, release("u1", 1));
          const older = yield* setup({
            site,
            record: (record) => ({ ...record, newest: { id: "u2", createdAt: signedAt(2) } }),
          });
          yield* older.core.check;
          assertKept(yield* older.after);

          const failed = yield* setup({
            site,
            record: (record) => ({ ...record, failed: ["u1"] }),
          });
          yield* failed.core.check;
          const result = yield* failed.after;
          assert.strictEqual(result.state.status, "idle");
          assert.strictEqual(result.activeId, undefined);
        }).pipe(Effect.scoped),
    );

    it.effect("only offers an update where the app may not download on its own", () =>
      Effect.gen(function* () {
        const site = makeFakeSite();
        publish(site, release("u1", 1));
        const { core, after } = yield* setup({ site, manualOnly: true });
        yield* core.check;
        const offered = yield* after;
        assert.strictEqual(offered.state.status, "available");
        assert.strictEqual(offered.activeId, undefined);
        assert.isFalse(site.requests.some((request) => request.path.startsWith("/assets/")));
        assert.isTrue(yield* core.download);
        assert.strictEqual((yield* after).activeId, "u1");
      }).pipe(Effect.scoped),
    );

    it.effect("rolls back to the package's own UI and server on a signed rollback", () =>
      Effect.gen(function* () {
        const site = makeFakeSite();
        const u1 = release("u1", 1);
        publish(
          site,
          rollbackRelease({ id: "r1", createdAt: signedAt(2), signer: testChain().desktop }),
        );
        const { core, after } = yield* setup({
          site,
          active: {
            _tag: "Bundle",
            id: "u1",
            root: "/unused",
            manifest: { format: 1, fingerprint: RUNTIME, version: "1.0.0", commit: "commit-u1" },
            update: u1.manifest as Extract<typeof u1.manifest, { type: "update" }>,
            pending: false,
          },
          record: (record) => ({
            ...record,
            confirmed: "u1",
            newest: { id: "u1", createdAt: signedAt(1) },
          }),
        });
        yield* core.check;
        const result = yield* after;
        assert.strictEqual(result.state.status, "ready");
        assert.isTrue(result.state.next?.builtin);
        assert.strictEqual(result.activeId, undefined);
        assert.strictEqual(result.record?.newest?.id, "r1");
        assert.strictEqual(result.record?.confirmed, null);
      }).pipe(Effect.scoped),
    );

    it.effect("drops the rollback note once a later update's launch is confirmed", () =>
      Effect.gen(function* () {
        const { core, published, after } = yield* setup({
          site: makeFakeSite(),
          record: (record) => ({
            ...record,
            pending: { id: "u2", launched: true },
            failed: ["u1"],
            rolledBack: { id: "u1", version: "1.0.0", commit: "commit-u1", createdAt: signedAt(1) },
          }),
        });
        assert.strictEqual((yield* core.state).rolledBack?.commit, "commit-u1");
        yield* core.updateRecord((record) => confirmRecord(record, "u2"));
        assert.isNull((yield* after).record?.rolledBack);
        assert.isNull((yield* core.state).rolledBack);
        assert.isNull(published.at(-1)?.rolledBack);
      }).pipe(Effect.scoped),
    );
  });
});
