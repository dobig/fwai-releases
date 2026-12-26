import {
  type FwaiDesktopUpdateBundle,
  type FwaiDesktopUpdateChannel,
  fwaiDesktopUpdateSha256,
  fwaiDesktopUpdateSignedAt,
  verifyFwaiDesktopUpdate,
} from "@t3tools/shared/fwaiDesktopUpdate";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { HOT_UPDATE_RESPONSE_FILE } from "./hotUpdateRecord.ts";

/** The web client; every other file of a bundle is server code, hashed at each launch. */
const CLIENT_PREFIX = "apps/server/dist/client/";

export type BundleCheck =
  | { readonly ok: true; readonly manifest: FwaiDesktopUpdateBundle; readonly response: string }
  | { readonly ok: false; readonly reason: string };

const refuse = (reason: string): BundleCheck => ({ ok: false, reason });

/** Inside `root` once resolved, so no path of a manifest can land outside its bundle. */
export function bundleFilePath(path: Path.Path, root: string, file: string): string | undefined {
  const target = path.resolve(root, file);
  const relative = path.relative(root, target);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  return target;
}

/**
 * The signed response's manifest, checked as when it was signed (`fwaiDesktopUpdateSignedAt`): a
 * certificate that has since expired still vouches for what it signed then, and a rotation's new
 * certificate for what it re-signed. The download runs this too, so it never installs what a
 * launch refuses.
 */
export function checkSignedResponse(
  text: string,
  input: {
    readonly rootPem: string;
    readonly channel: FwaiDesktopUpdateChannel;
    readonly runtimeVersion: string;
  },
): BundleCheck {
  const signedAt = fwaiDesktopUpdateSignedAt(text);
  if (signedAt === undefined) return refuse("no signed update");
  const checked = verifyFwaiDesktopUpdate(text, input.rootPem, signedAt, {
    channel: input.channel,
    runtimeVersion: input.runtimeVersion,
  });
  if (!checked.ok) return refuse(checked.reason);
  if (checked.manifest.type !== "update") return refuse("not an update");
  return { ok: true, manifest: checked.manifest, response: text };
}

/**
 * An installed bundle the app may run: its signed response checks out and is for `id`, no file is
 * missing, a link or of another size, and the server's files hash as signed. The client's files
 * are only sized, so a launch does not hash the whole UI.
 */
export const verifyInstalledBundle = Effect.fn("desktop.fwaiHotUpdate.verifyInstalledBundle")(
  function* (input: {
    readonly root: string;
    readonly id: string;
    readonly rootPem: string;
    readonly channel: FwaiDesktopUpdateChannel;
    readonly runtimeVersion: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const rootInfo = yield* fs.lstat(input.root).pipe(Effect.option);
    if (Option.isNone(rootInfo) || rootInfo.value.type !== "Directory") {
      return refuse("the bundle directory is missing");
    }
    const text = yield* fs
      .readFileString(path.join(input.root, HOT_UPDATE_RESPONSE_FILE))
      .pipe(Effect.option);
    if (Option.isNone(text)) return refuse("the bundle has no signed update");
    const checked = checkSignedResponse(text.value, input);
    if (!checked.ok) return checked;
    if (checked.manifest.id !== input.id)
      return refuse(`the signed update is ${checked.manifest.id}`);
    for (const file of checked.manifest.files) {
      const target = bundleFilePath(path, input.root, file.path);
      if (target === undefined) return refuse(`${file.path} is outside the bundle`);
      const info = yield* fs.lstat(target).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== "File") {
        return refuse(`${file.path} is missing or not a file`);
      }
      if (Number(info.value.size) !== file.size) return refuse(`${file.path} has changed`);
      if (file.path.startsWith(CLIENT_PREFIX)) continue;
      const bytes = yield* fs.readFile(target).pipe(Effect.option);
      if (Option.isNone(bytes) || fwaiDesktopUpdateSha256(bytes.value) !== file.sha256) {
        return refuse(`${file.path} has changed`);
      }
    }
    return checked;
  },
);
