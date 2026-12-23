import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readLocalGrantFile } from "./localGrantFile.ts";

const GRANT = "fwai-desktop-grant-0123456789abcdef0123456789abcdef";
const OTHER_GRANT = "fwai-desktop-grant-fedcba9876543210fedcba9876543210";

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fwai-grant-" });
  const directory = path.join(root, "fwai-desktop-calls");
  yield* fileSystem.makeDirectory(directory, { mode: 0o700 });
  yield* fileSystem.chmod(directory, 0o700);
  const secret = path.join(root, "id_ed25519");
  yield* fileSystem.writeFileString(secret, "PRIVATE KEY", { mode: 0o600 });
  return { root, directory, secret, owner: { uid: process.getuid?.() } };
});

it.layer(NodeServices.layer)("readLocalGrantFile", (it) => {
  it.effect("reads only a private grant file, whatever path the server names", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, directory, secret, owner } = yield* setup;
      const grant = path.join(directory, GRANT);
      yield* fileSystem.writeFileString(grant, "PAIRCODE1234\n", { mode: 0o600 });
      assert.strictEqual(yield* readLocalGrantFile(grant, owner), "PAIRCODE1234");

      const elsewhere = path.join(root, GRANT);
      yield* fileSystem.writeFileString(elsewhere, "PAIRCODE1234\n", { mode: 0o600 });
      for (const named of [secret, GRANT, `${grant}.bak`, elsewhere]) {
        const refused = yield* Effect.flip(readLocalGrantFile(named, owner));
        assert.strictEqual(refused.reason, "not a grant file");
      }

      if (owner.uid !== undefined) {
        yield* fileSystem.chmod(grant, 0o644);
        const shared = yield* Effect.flip(readLocalGrantFile(grant, owner));
        assert.strictEqual(shared.reason, "not private to this user");
        yield* fileSystem.chmod(grant, 0o600);
        yield* fileSystem.chmod(directory, 0o755);
        const open = yield* Effect.flip(readLocalGrantFile(grant, owner));
        assert.strictEqual(open.reason, "not private to this user");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("never reads another file through a link named like a grant", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { directory, secret, owner } = yield* setup;

      const symlink = path.join(directory, GRANT);
      yield* fileSystem.symlink(secret, symlink);
      const followed = yield* Effect.flip(readLocalGrantFile(symlink, owner));
      assert.notInclude(followed.message, "PRIVATE KEY");
      assert.oneOf(followed.reason, ["not a grant file", "not readable here"]);

      if (owner.uid !== undefined) {
        const hardLink = path.join(directory, OTHER_GRANT);
        yield* fileSystem.link(secret, hardLink);
        const linked = yield* Effect.flip(readLocalGrantFile(hardLink, owner));
        assert.strictEqual(linked.reason, "not private to this user");
      }
    }).pipe(Effect.scoped),
  );
});
