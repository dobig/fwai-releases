// oxlint-disable effecttsgo/node-builtin-import -- A small JSON file in the sync directory, read and written with node:fs.
// fwai: what a file's comparable content was, by the digest Mutagen gives its ancestor.
// Mutagen reports only the ancestor's digest, never its bytes; for an index, whose comparable
// content ignores stat data, the answer must have been worked out when that version was here.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const PER_PATH = 8;
const MAX_PATHS = 512;

export interface AncestorCache {
  readonly get: (path: string, digest: string) => string | undefined;
  readonly set: (path: string, digest: string, canonical: string) => void;
}

/** Keyed per binding and path, kept on this computer only. */
export const makeAncestorCache = (file: string | null): AncestorCache => {
  let entries = new Map<string, Array<readonly [string, string]>>();
  if (file !== null) {
    try {
      const raw = JSON.parse(NodeFS.readFileSync(file, "utf8")) as Record<
        string,
        Array<[string, string]>
      >;
      entries = new Map(
        Object.entries(raw).filter(
          ([, pairs]) =>
            Array.isArray(pairs) &&
            pairs.every((pair) => typeof pair[0] === "string" && typeof pair[1] === "string"),
        ),
      );
    } catch {
      // Nothing saved yet.
    }
  }
  const save = () => {
    if (file === null) return;
    try {
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${process.pid}.tmp`;
      NodeFS.writeFileSync(temporary, JSON.stringify(Object.fromEntries(entries)), {
        mode: 0o600,
      });
      NodeFS.renameSync(temporary, file);
    } catch {
      // A lost cache only costs a fallback to the next rule.
    }
  };
  return {
    get: (path, digest) => entries.get(path)?.find(([known]) => known === digest)?.[1],
    set: (path, digest, canonical) => {
      const pairs = entries.get(path) ?? [];
      if (pairs.some(([known, value]) => known === digest && value === canonical)) return;
      const next = [[digest, canonical] as const, ...pairs.filter(([known]) => known !== digest)];
      entries.delete(path);
      entries.set(path, next.slice(0, PER_PATH));
      while (entries.size > MAX_PATHS) entries.delete(entries.keys().next().value!);
      save();
    },
  };
};
