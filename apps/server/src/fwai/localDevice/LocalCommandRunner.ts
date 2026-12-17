// fwai: what runs a cloud environment's command on this computer. The channel (localExecAgent.ts)
// decides whether a request may run, times out and cancels it by interrupting `run`, and batches
// the output; the runner only starts the command and reports what it does.
import {
  type EnvironmentId,
  FwaiLocalExecFailureReason,
  type FwaiLocalExecOutputStream,
  type FwaiLocalExecRequest,
  type FwaiLocalSyncedFolder,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export interface LocalCommandExecution {
  readonly request: FwaiLocalExecRequest;
  /** The cloud environment that sent it, for the local audit log. */
  readonly environmentId: EnvironmentId;
  /** The folders synced here as the request arrived, where a `binding` base is found. */
  readonly syncedFolders: ReadonlyArray<FwaiLocalSyncedFolder>;
  /** Once the process has started, with the directory it runs in, absolute on this computer. */
  readonly started: (cwd: string) => Effect.Effect<void>;
  /** Output as it arrives, in order; the channel batches it. */
  readonly output: (stream: FwaiLocalExecOutputStream, data: string) => Effect.Effect<void>;
}

export interface LocalCommandExit {
  readonly exitCode: number;
  /** The signal that ended it on macOS or Linux, e.g. `SIGSEGV`. */
  readonly signal: string | null;
}

/** The command could not be started here. */
export class LocalCommandFailure extends Schema.TaggedError<LocalCommandFailure>()(
  "LocalCommandFailure",
  {
    code: Schema.Literals(["unsupported_platform", "spawn_failed"]),
    reason: Schema.optional(FwaiLocalExecFailureReason),
    message: Schema.String,
  },
) {}

export class LocalCommandRunner extends Context.Service<
  LocalCommandRunner,
  {
    /**
     * Runs the command to its exit. Interrupting it (cancel, timeout, the link away past its grace) must end
     * the command's whole process tree before the interruption completes.
     */
    readonly run: (
      execution: LocalCommandExecution,
    ) => Effect.Effect<LocalCommandExit, LocalCommandFailure>;
  }
>()("t3/fwai/localDevice/LocalCommandRunner") {}

/** Refuses every command, saying why; where this computer has no executor (localExecHost.ts). */
export const layerUnsupported = (
  message = "This computer cannot run commands from cloud environments yet.",
) =>
  Layer.succeed(
    LocalCommandRunner,
    LocalCommandRunner.of({
      run: Effect.fn("LocalCommandRunner.run")(function* () {
        return yield* new LocalCommandFailure({ code: "unsupported_platform", message });
      }),
    }),
  );
