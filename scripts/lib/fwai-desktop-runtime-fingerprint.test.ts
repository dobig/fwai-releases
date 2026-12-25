import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  computeDesktopRuntimeFingerprint,
  FINGERPRINT_INPUTS,
} from "./fwai-desktop-runtime-fingerprint.ts";

const lockfile = (nodePty: string) => `---
lockfileVersion: '9.0'

importers:

  .:
    configDependencies: {}

---
lockfileVersion: '9.0'

importers:

  apps/server:
    dependencies:
      effect:
        specifier: 4.2.0
        version: 4.2.0
      node-pty:
        specifier: ${nodePty}
        version: ${nodePty}

  apps/desktop:
    dependencies:
      ffi-rs:
        specifier: 1.3.2
        version: 1.3.2

packages:

  effect@4.2.0:
    resolution: {integrity: sha512-effect}

  ffi-rs@1.3.2:
    resolution: {integrity: sha512-ffi}

  node-addon-api@7.1.1:
    resolution: {integrity: sha512-addon}

  node-pty@${nodePty}:
    resolution: {integrity: sha512-pty-${nodePty}}

snapshots:

  effect@4.2.0: {}

  ffi-rs@1.3.2: {}

  node-addon-api@7.1.1: {}

  node-pty@${nodePty}:
    dependencies:
      node-addon-api: 7.1.1
`;

const baseFiles: Record<string, string> = {
  "apps/desktop/package.json": '{\n  "name": "@t3tools/desktop",\n  "version": "1.0.0"\n}\n',
  "apps/desktop/src/main.ts":
    'import { DesktopUpdateState } from "@t3tools/contracts";\nexport const main = 1;\n',
  "apps/desktop/src/main.test.ts": "test;\n",
  "apps/server/src/server.ts": "export const server = 1;\n",
  "apps/server/package.json": '{ "name": "t3", "version": "1.0.0" }\n',
  "apps/web/src/app.tsx": "export const app = 1;\n",
  "packages/shared/src/relayClient.ts": 'export const CLOUDFLARED_VERSION = "2026.10.4";\n',
  "packages/shared/src/util.ts": "export const util = 1;\n",
  "native/resource-monitor/src/main.rs": "fn main() {}\n",
  ...Object.fromEntries(
    FINGERPRINT_INPUTS.packaging.map((file) => [file, `export const packaging = "${file}";\n`]),
  ),
  "pnpm-lock.yaml": lockfile("1.2.0"),
  "pnpm-workspace.yaml": "allowBuilds:\n  node-pty: true\n  esbuild: true\n",
  ...Object.fromEntries(
    FINGERPRINT_INPUTS.contracts.map((file) => [file, `export const contract = "${file}";\n`]),
  ),
  "packages/contracts/package.json":
    '{ "name": "@t3tools/contracts", "version": "1.0.0", "exports": { ".": "./src/index.ts" } }\n',
  "packages/contracts/src/index.ts":
    'export * from "./orchestration.ts";\nexport * from "./desktopUpdate.ts";\nexport * from "./ipc.ts";\n',
  "packages/contracts/src/ipc.ts":
    'import { ClientSettings } from "./settings.ts";\nexport const bridge = ClientSettings;\n',
  "packages/contracts/src/settings.ts": "export const ClientSettings = 1;\n",
  "packages/contracts/src/desktopUpdate.ts": "export const DesktopUpdateState = 1;\n",
  "packages/contracts/src/orchestration.ts": "export const Orchestration = 1;\n",
  "apps/server/src/persistence/Migrations.ts": "export const migrations = [];\n",
  "apps/server/src/persistence/Migrations/001_Initial.ts": "export default 1;\n",
  "apps/server/src/persistence/fwai/Migrations.ts": "export const fwaiMigrations = [];\n",
  "apps/server/src/persistence/fwai/Migrations/001_Fwai.ts": "export default 1;\n",
};

const run = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(Effect.service(ChildProcessSpawner.ChildProcessSpawner), (spawner) =>
    spawner.string(ChildProcess.make("git", args, { cwd })),
  );

const fingerprintOf = Effect.fn("fingerprintOf")(function* (
  files: Record<string, string>,
  version = "1.0.0",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-runtime-fingerprint-" });
  for (const [file, content] of Object.entries(files)) {
    yield* fs.makeDirectory(path.dirname(path.join(repoRoot, file)), { recursive: true });
    yield* fs.writeFileString(path.join(repoRoot, file), content);
  }
  yield* run(repoRoot, ["init", "-q"]);
  yield* run(repoRoot, ["add", "-A"]);
  return yield* computeDesktopRuntimeFingerprint({ repoRoot, version });
}, Effect.scoped);

const changed = (file: string, content: string) => ({ ...baseFiles, [file]: content });

it.layer(NodeServices.layer)("desktop runtime fingerprint", (it) => {
  it.effect("ignores ordinary web, server and package changes, tests and line endings", () =>
    Effect.gen(function* () {
      const base = yield* fingerprintOf(baseFiles);
      const same = [
        changed("apps/web/src/app.tsx", "export const app = 2;\n"),
        changed("apps/server/src/server.ts", "export const server = 2;\n"),
        changed("apps/server/package.json", '{ "name": "t3", "version": "1.0.1" }\n'),
        changed("packages/shared/src/util.ts", "export const util = 2;\n"),
        changed("packages/contracts/src/orchestration.ts", "export const Orchestration = 2;\n"),
        changed("apps/desktop/src/main.test.ts", "test(2);\n"),
        changed(
          "apps/desktop/package.json",
          '{\n  "name": "@t3tools/desktop",\n  "version": "9.9.9"\n}\n',
        ),
        Object.fromEntries(
          Object.entries(baseFiles).map(([file, content]) => [
            file,
            content.replaceAll("\n", "\r\n"),
          ]),
        ),
      ];
      const results = yield* Effect.forEach(same, (files) => fingerprintOf(files), {
        concurrency: "unbounded",
      });
      for (const result of results) assert.strictEqual(result.fingerprint, base.fingerprint);
    }),
  );

  it.effect(
    "changes with the version, shell, dependencies, contracts, natives and migrations",
    () =>
      Effect.gen(function* () {
        const base = yield* fingerprintOf(baseFiles);
        const cases = [
          ["version", baseFiles, "1.0.1"],
          ["shell", changed("apps/desktop/src/main.ts", "export const main = 2;\n")],
          ["shell", changed("apps/desktop/src/preload.ts", "export const bridge = 1;\n")],
          ["dependencies", changed("pnpm-lock.yaml", lockfile("1.3.0"))],
          [
            "dependencies",
            changed("pnpm-workspace.yaml", "allowBuilds:\n  node-pty: false\n  esbuild: true\n"),
          ],
          [
            "dependencies",
            changed(
              "packages/shared/src/relayClient.ts",
              'export const CLOUDFLARED_VERSION = "2027.1.0";\n',
            ),
          ],
          ["packaging", changed("scripts/build-desktop-artifact.ts", "export const layout = 2;\n")],
          [
            "packaging",
            changed("apps/mobile/certs/fwai-updates-root.pem", "-----BEGIN CERTIFICATE-----\n"),
          ],
          ["contracts", changed("packages/contracts/src/ipc.ts", "export const bridge = 2;\n")],
          [
            "contracts",
            changed("packages/contracts/src/settings.ts", "export const ClientSettings = 2;\n"),
          ],
          [
            "contracts",
            changed(
              "packages/contracts/src/desktopUpdate.ts",
              "export const DesktopUpdateState = 2;\n",
            ),
          ],
          [
            "contracts",
            changed("packages/contracts/src/desktopBootstrap.ts", "export const bootstrap = 2;\n"),
          ],
          ["native", changed("native/resource-monitor/src/main.rs", "fn main() { 1; }\n")],
          [
            "migrations",
            changed("apps/server/src/persistence/Migrations/002_Next.ts", "export default 2;\n"),
          ],
          [
            "migrations",
            changed(
              "apps/server/src/persistence/fwai/Migrations/002_Fwai.ts",
              "export default 2;\n",
            ),
          ],
        ] as const;
        const results = yield* Effect.forEach(
          cases,
          ([part, files, version]) =>
            Effect.map(fingerprintOf(files, version), (next) => [part, next] as const),
          { concurrency: "unbounded" },
        );
        for (const [part, next] of results) {
          assert.notStrictEqual(next.fingerprint, base.fingerprint, part);
          if (part !== "version") assert.notStrictEqual(next.parts[part], base.parts[part], part);
        }
      }),
  );

  it.effect("refuses a shell import it cannot follow", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        fingerprintOf(
          changed("apps/desktop/src/main.ts", 'import { Missing } from "@t3tools/contracts";\n'),
        ),
      );
      assert.isTrue(exit._tag === "Failure");
    }),
  );

  it.effect("ignores lockfile packages outside the runtime externals", () =>
    Effect.gen(function* () {
      const base = yield* fingerprintOf(baseFiles);
      const effectBumped = baseFiles["pnpm-lock.yaml"]!.replaceAll("4.2.0", "4.3.0");
      assert.strictEqual(
        (yield* fingerprintOf(changed("pnpm-lock.yaml", effectBumped))).parts.dependencies,
        base.parts.dependencies,
      );
    }),
  );
});
