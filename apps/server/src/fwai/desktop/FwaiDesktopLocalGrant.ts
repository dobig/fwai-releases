// fwai: local grants, which let a desktop app serve desktop calls on a server it did not launch
// (`fwai serve`, `fwai service`) once it shows it runs on the same computer. The code goes into a
// file in this server's state directory, readable by its OS user only, and is bound to the
// desktop's DPoP key; whoever can read that directory can already pair with `fwai pair`.
import {
  AuthEnvironmentMaintainScope,
  FWAI_DESKTOP_LOCAL_GRANT_DIRECTORY,
  type FwaiDesktopLocalGrant,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as PairingGrantStore from "../../auth/PairingGrantStore.ts";
import * as ServerConfig from "../../config.ts";
import { DESKTOP_LOCAL_GRANT_SUBJECT } from "./FwaiDesktopCalls.ts";

/** Long enough to read the file and spend the code once; it is useless after. */
const GRANT_TTL = Duration.minutes(1);

export class FwaiDesktopLocalGrantError extends Schema.TaggedError<FwaiDesktopLocalGrantError>()(
  "FwaiDesktopLocalGrantError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not write the desktop's local grant.";
  }
}

export class FwaiDesktopLocalGrants extends Context.Service<
  FwaiDesktopLocalGrants,
  {
    /**
     * Writes a fresh code for the key `proofKeyThumbprint` names and gives its file. Only the
     * newest code stays: issuing one revokes the one before and removes its file.
     */
    readonly issue: (
      proofKeyThumbprint: string,
    ) => Effect.Effect<FwaiDesktopLocalGrant, FwaiDesktopLocalGrantError>;
  }
>()("t3/fwai/desktop/FwaiDesktopLocalGrant/FwaiDesktopLocalGrants") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const grants = yield* PairingGrantStore.PairingGrantStore;
  const random = yield* SecureRandom.SecureRandom;
  const directory = path.join(config.stateDir, FWAI_DESKTOP_LOCAL_GRANT_DIRECTORY);
  const lock = yield* Semaphore.make(1);
  let current: { readonly id: string; readonly path: string } | undefined;

  const discard = (grant: { readonly id: string; readonly path: string }) =>
    grants
      .revoke(grant.id)
      .pipe(
        Effect.ignore,
        Effect.andThen(fileSystem.remove(grant.path, { force: true }).pipe(Effect.ignore)),
      );

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => (current === undefined ? Effect.void : discard(current))),
  );

  const issue = Effect.fn("FwaiDesktopLocalGrants.issue")(
    function* (proofKeyThumbprint: string) {
      if (current !== undefined) {
        yield* discard(current);
        current = undefined;
      }
      const issued = yield* grants.issueOneTimeToken({
        ttl: GRANT_TTL,
        scopes: [AuthEnvironmentMaintainScope],
        subject: DESKTOP_LOCAL_GRANT_SUBJECT,
        label: "Desktop app on this computer",
        proofKeyThumbprint,
      });
      const bytes = yield* random.randomBytes(16);
      const name = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
      const file = path.join(directory, `fwai-desktop-grant-${name}`);
      yield* fileSystem.makeDirectory(directory, { recursive: true, mode: 0o700 });
      // The desktop reads only from a private directory, whoever made this one.
      yield* fileSystem.chmod(directory, 0o700);
      yield* fileSystem.writeFileString(file, issued.credential, { flag: "wx", mode: 0o600 });
      current = { id: issued.id, path: file };
      return { path: file } satisfies FwaiDesktopLocalGrant;
    },
    lock.withPermits(1),
    Effect.mapError((cause) => new FwaiDesktopLocalGrantError({ cause })),
  );

  return FwaiDesktopLocalGrants.of({ issue });
});

export const layer = Layer.effect(FwaiDesktopLocalGrants, make);
