import {
  type EnvironmentId,
  ProjectWriteFileError,
  type ProjectWriteFileInput,
} from "@t3tools/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { fileContentRevision } from "@t3tools/shared/fwaiFileContentRevision";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";

import {
  getProjectFileQueryAtom,
  getUnsavedProjectFile,
  updateUnsavedProjectFile,
} from "../projectFilesQueryState";

interface FileDraftTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
}

type WriteProjectFile = (
  environmentId: EnvironmentId,
  input: ProjectWriteFileInput,
) => Promise<AtomCommandResult<unknown, unknown>>;

const writeProjectFile: WriteProjectFile = (environmentId, input) =>
  runAtomCommand(appAtomRegistry, projectEnvironment.writeFile, { environmentId, input });

const isProjectWriteFileError = Schema.is(ProjectWriteFileError);

export function isFileChangedOnDisk(result: AtomCommandResult<unknown, unknown>): boolean {
  if (result._tag === "Success") return false;
  const error = squashAtomCommandFailure(result);
  return isProjectWriteFileError(error) && error.failure === "changed_on_disk";
}

/** Autosave waits while the person has not chosen between their draft and the file on disk. */
export function canAutosaveFileDraft({
  environmentId,
  cwd,
  relativePath,
}: FileDraftTarget): boolean {
  const unsaved = getUnsavedProjectFile(environmentId, cwd, relativePath);
  return unsaved?.changedOnDisk !== true || unsaved.replaces === null;
}

/**
 * Writes the draft only over a text it was made from. A server that predates `ifRevisions`
 * ignores it and writes as before, so it never reports `changed_on_disk`.
 */
export async function persistFileDraft(
  { environmentId, cwd, relativePath }: FileDraftTarget,
  contents: string,
  write: WriteProjectFile = writeProjectFile,
): Promise<AtomCommandResult<unknown, unknown>> {
  const unsaved = getUnsavedProjectFile(environmentId, cwd, relativePath);
  // Without a draft there is nothing to save, and nothing that says what a save may replace.
  if (unsaved === null) return AsyncResult.success(undefined);
  const { replaces } = unsaved;
  const result = await write(environmentId, {
    cwd,
    relativePath,
    contents,
    ...(replaces === null || replaces === undefined ? {} : { ifRevisions: replaces }),
  });
  if (result._tag === "Success" || replaces === undefined) return result;
  if (replaces === null) {
    // The person's decision covers one save, so the question is open again.
    updateUnsavedProjectFile(environmentId, cwd, relativePath, { replaces: [] });
  } else if (isFileChangedOnDisk(result)) {
    updateUnsavedProjectFile(environmentId, cwd, relativePath, { changedOnDisk: true });
    appAtomRegistry.refresh(getProjectFileQueryAtom(environmentId, cwd, relativePath));
  } else if (isAtomCommandInterrupted(result) || isAtomCommandOutcomeUnknown(result)) {
    // The save may have arrived without an answer, and must not look like somebody else's change.
    updateUnsavedProjectFile(environmentId, cwd, relativePath, {
      replaces: [...replaces, fileContentRevision(contents)],
    });
  }
  return result;
}
