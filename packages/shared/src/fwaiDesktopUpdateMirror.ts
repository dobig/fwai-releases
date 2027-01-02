import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Full desktop updates as fwaii.com mirrors them: the files of each
 * release at `v<version>/<GitHub file name>`, with byte ranges, and `latest.json` naming the
 * version and, in `updates`, the files already there. The update manifest (version, sha512) only
 * ever comes from GitHub; the mirror only says which files it has.
 */
export const FWAI_DESKTOP_UPDATE_MIRROR_BASE = "https://fwaii.com/download/fwai/";

export const fwaiDesktopUpdateMirrorIndexUrl = (base: string = FWAI_DESKTOP_UPDATE_MIRROR_BASE) =>
  new URL("latest.json", base).href;

export const fwaiDesktopUpdateMirrorFileUrl = (
  version: string,
  name: string,
  base: string = FWAI_DESKTOP_UPDATE_MIRROR_BASE,
) => new URL(`v${encodeURIComponent(version)}/${encodeURIComponent(name)}`, base).href;

const MirroredFile = Schema.Struct({
  name: Schema.String,
  size: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
});

const MirrorIndex = Schema.Struct({
  version: Schema.String,
  updates: Schema.optional(Schema.Array(MirroredFile)),
});

export interface FwaiDesktopUpdateMirrorIndex {
  readonly version: string;
  /** Name to size; absent when the site does not mirror update files (yet). */
  readonly updates: ReadonlyMap<string, number> | null;
}

const decodeMirrorIndex = Schema.decodeUnknownOption(Schema.fromJsonString(MirrorIndex));

export function decodeFwaiDesktopUpdateMirrorIndex(
  text: string,
): FwaiDesktopUpdateMirrorIndex | null {
  return Option.match(decodeMirrorIndex(text), {
    onNone: () => null,
    onSome: (index) => ({
      version: index.version,
      updates:
        index.updates === undefined
          ? null
          : new Map(index.updates.map((file) => [file.name, file.size] as const)),
    }),
  });
}
