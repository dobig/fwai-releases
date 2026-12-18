// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Keeps losing versions in the state directory with node:fs, from plain Node code on both sides.
// fwai: the losing version of a settled conflict, kept outside the synced folder: a copy
// inside it would sync, show up in the agent's tree and in git status. On the computer it lives in
// fwai's state directory, in the cloud in the environment server's. Deleted after 7 days.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const CONFLICT_COPY_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

const ID = /^(\d{8}T\d{6}Z)-([0-9a-f]{8})$/;
const SAFE_BINDING = /^[a-z0-9]{8,32}$/;

interface Meta {
  readonly savedAt: string;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly executable: boolean;
    /** The loser had no such file (a database's journal): restoring removes it. */
    readonly absent: boolean;
  }>;
}

export interface CopiedFile {
  readonly path: string;
  /** Null: the file was not there, and restoring removes it. */
  readonly bytes: Buffer | null;
  readonly executable: boolean;
}

/** One loser: a file, or files that only make sense together (a database and its journals). */
export interface ConflictCopy {
  readonly id: string;
  readonly files: ReadonlyArray<CopiedFile>;
}

const stamp = (date: Date) =>
  date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");

const parseStamp = (value: string) =>
  Date.parse(
    `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(9, 11)}:${value.slice(11, 13)}:${value.slice(13, 15)}Z`,
  );

export interface ConflictCopyStore {
  readonly save: (input: {
    readonly bindingId: string;
    readonly files: ReadonlyArray<{
      readonly path: string;
      readonly bytes: Uint8Array | null;
      readonly executable?: boolean | undefined;
    }>;
  }) => string;
  readonly read: (bindingId: string, id: string) => ConflictCopy | null;
  /** Deletes copies older than `maxAgeMs`; returns how many went. */
  readonly prune: (maxAgeMs?: number) => number;
}

export const makeConflictCopyStore = (
  root: string,
  now: () => Date = () => new Date(),
): ConflictCopyStore => {
  const dirOf = (bindingId: string, id: string) => {
    if (!SAFE_BINDING.test(bindingId) || !ID.test(id)) return null;
    return NodePath.join(root, bindingId, id);
  };
  return {
    save: (input) => {
      const id = `${stamp(now())}-${NodeCrypto.randomBytes(4).toString("hex")}`;
      const dir = dirOf(input.bindingId, id);
      if (dir === null) throw new Error(`not a binding id: ${input.bindingId}`);
      NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
      input.files.forEach((file, index) => {
        if (file.bytes !== null) {
          NodeFS.writeFileSync(NodePath.join(dir, `content-${index}`), file.bytes, { mode: 0o600 });
        }
      });
      const meta: Meta = {
        savedAt: now().toISOString(),
        files: input.files.map((file) => ({
          path: file.path,
          executable: file.executable === true,
          absent: file.bytes === null,
        })),
      };
      NodeFS.writeFileSync(NodePath.join(dir, "meta.json"), `${JSON.stringify(meta)}\n`, {
        mode: 0o600,
      });
      return id;
    },
    read: (bindingId, id) => {
      const dir = dirOf(bindingId, id);
      if (dir === null) return null;
      try {
        const meta = JSON.parse(
          NodeFS.readFileSync(NodePath.join(dir, "meta.json"), "utf8"),
        ) as Meta;
        if (!Array.isArray(meta.files) || meta.files.length === 0) return null;
        return {
          id,
          files: meta.files.map((file, index) => ({
            path: String(file.path),
            bytes: file.absent ? null : NodeFS.readFileSync(NodePath.join(dir, `content-${index}`)),
            executable: file.executable === true,
          })),
        };
      } catch {
        return null;
      }
    },
    prune: (maxAgeMs = CONFLICT_COPY_MAX_AGE_MS) => {
      const cutoff = now().getTime() - maxAgeMs;
      let removed = 0;
      let bindings: Array<string>;
      try {
        bindings = NodeFS.readdirSync(root);
      } catch {
        return 0;
      }
      for (const binding of bindings) {
        const bindingDir = NodePath.join(root, binding);
        let ids: Array<string>;
        try {
          ids = NodeFS.readdirSync(bindingDir);
        } catch {
          continue;
        }
        for (const id of ids) {
          const match = ID.exec(id);
          if (match === null) continue;
          const savedAt = parseStamp(match[1]!);
          if (!Number.isFinite(savedAt) || savedAt > cutoff) continue;
          NodeFS.rmSync(NodePath.join(bindingDir, id), { recursive: true, force: true });
          removed++;
        }
        try {
          if (NodeFS.readdirSync(bindingDir).length === 0) NodeFS.rmdirSync(bindingDir);
        } catch {
          continue;
        }
      }
      return removed;
    },
  };
};
