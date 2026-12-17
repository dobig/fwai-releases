// fwai: the local record of every command a cloud environment asked this computer to run. Only
// this computer writes it; the cloud has no method that reaches it. One JSON line per command in
// `stateDir/fwai-local-exec-audit.jsonl`, moved to `.1` when it grows past its size.
import {
  type FwaiLocalExecAuditEntry,
  FwaiLocalExecAuditEntry as AuditEntrySchema,
  type FwaiLocalExecAuditListInput,
  type FwaiLocalExecAuditListResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../../config.ts";

export const AUDIT_FILE_NAME = "fwai-local-exec-audit.jsonl";
const MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_LIST_LIMIT = 200;

export class LocalExecAuditLog extends Context.Service<
  LocalExecAuditLog,
  {
    readonly path: string;
    /** Never fails: a log that cannot be written is reported, not allowed to stop a command. */
    readonly append: (entry: FwaiLocalExecAuditEntry) => Effect.Effect<void>;
    /** Newest first, across the current file and the rotated one. */
    readonly list: (
      input: FwaiLocalExecAuditListInput,
    ) => Effect.Effect<FwaiLocalExecAuditListResult>;
  }
>()("t3/fwai/localDevice/LocalExecAuditLog") {}

const encodeEntry = Schema.encodeSync(Schema.fromJsonString(AuditEntrySchema));
const decodeEntry = Schema.decodeUnknownOption(Schema.fromJsonString(AuditEntrySchema));

export const make = Effect.fn("LocalExecAuditLog.make")(function* (options: {
  readonly path: string;
  readonly maxBytes?: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const { path } = options;
  const rotated = `${path}.1`;
  const maxBytes = options.maxBytes ?? MAX_BYTES;
  const lock = Semaphore.makeUnsafe(1);

  const append = (entry: FwaiLocalExecAuditEntry) =>
    lock
      .withPermit(
        Effect.gen(function* () {
          const line = `${encodeEntry(entry)}\n`;
          yield* fs.makeDirectory(paths.dirname(path), { recursive: true });
          const size = yield* fs.stat(path).pipe(
            Effect.map((info) => Number(info.size)),
            Effect.orElseSucceed(() => 0),
          );
          if (size > 0 && size + Buffer.byteLength(line) > maxBytes) {
            yield* fs.rename(path, rotated);
          }
          yield* fs.writeFileString(path, line, { flag: "a", mode: 0o600 });
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("the local execution audit log could not be written", { cause }),
        ),
      );

  const readEntries = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map((text) =>
        text.split("\n").flatMap((line) => {
          if (line.trim() === "") return [];
          const decoded = decodeEntry(line);
          return decoded._tag === "Some" ? [decoded.value] : [];
        }),
      ),
      Effect.orElseSucceed((): ReadonlyArray<FwaiLocalExecAuditEntry> => []),
    );

  const list = (input: FwaiLocalExecAuditListInput) =>
    lock.withPermit(
      Effect.gen(function* () {
        const entries = [...(yield* readEntries(rotated)), ...(yield* readEntries(path))];
        const before = input.before === undefined ? null : Date.parse(input.before);
        // Lines go in as commands finish; the list is ordered by when each arrived.
        const newestFirst = entries
          .filter((entry) => before === null || Date.parse(entry.at) < before)
          .toSorted((left, right) => Date.parse(right.at) - Date.parse(left.at));
        return { entries: newestFirst.slice(0, input.limit ?? DEFAULT_LIST_LIMIT), path };
      }),
    );

  return LocalExecAuditLog.of({ path, append, list });
});

export const layer = Layer.effect(
  LocalExecAuditLog,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const paths = yield* Path.Path;
    return yield* make({ path: paths.join(config.stateDir, AUDIT_FILE_NAME) });
  }),
);
