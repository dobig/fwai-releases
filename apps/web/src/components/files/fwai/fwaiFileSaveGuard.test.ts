import {
  EnvironmentId,
  ProjectWriteFileError,
  type ProjectWriteFileInput,
} from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { fileContentRevision } from "@t3tools/shared/fwaiFileContentRevision";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  clearProjectFileQueryData,
  confirmProjectFileQueryData,
  getUnsavedProjectFile,
  setProjectFileQueryData,
  updateUnsavedProjectFile,
} from "../projectFilesQueryState";
import { canAutosaveFileDraft, persistFileDraft } from "./fwaiFileSaveGuard";

const environmentId = EnvironmentId.make("fwai-file-save-guard-test");

function openDraft(relativePath: string) {
  const target = { environmentId, cwd: "/repo", relativePath };
  const sent: ProjectWriteFileInput[] = [];
  return {
    target,
    sent,
    edit: (contents: string, shown: string) =>
      setProjectFileQueryData(environmentId, target.cwd, relativePath, contents, shown),
    unsaved: () => getUnsavedProjectFile(environmentId, target.cwd, relativePath),
    save: (contents: string, reply: AtomCommandResult<unknown, unknown>) =>
      persistFileDraft(target, contents, async (_environmentId, input) => {
        sent.push(input);
        return reply;
      }),
    [Symbol.dispose]: () => clearProjectFileQueryData(environmentId, target.cwd, relativePath),
  };
}

const changedOnDisk = AsyncResult.failure(
  Cause.fail(
    new ProjectWriteFileError({
      cwd: "/repo",
      relativePath: "refused.md",
      failure: "changed_on_disk",
    }),
  ),
);

describe("file save guard", () => {
  it("stops autosave after a refused save until the person decides to save over the file", async () => {
    using draft = openDraft("refused.md");
    draft.edit("one\ntyped", "one\n");
    draft.edit("one\ntyped more", "one\ntyped");
    await draft.save("one\ntyped more", changedOnDisk);
    expect(draft.sent.at(-1)?.ifRevisions).toEqual([fileContentRevision("one\n")]);
    expect(draft.unsaved()?.changedOnDisk).toBe(true);
    expect(canAutosaveFileDraft(draft.target)).toBe(false);

    updateUnsavedProjectFile(environmentId, "/repo", "refused.md", { replaces: null });
    expect(canAutosaveFileDraft(draft.target)).toBe(true);
    await draft.save("one\ntyped more", AsyncResult.success(undefined));
    expect(draft.sent.at(-1)).not.toHaveProperty("ifRevisions");
  });

  it("lets the next save replace what a lost or newer save left on disk", async () => {
    using draft = openDraft("lost.md");
    draft.edit("two\n", "one\n");
    await draft.save("two\n", AsyncResult.failure(Cause.interrupt()));
    expect(draft.unsaved()?.replaces).toEqual([
      fileContentRevision("one\n"),
      fileContentRevision("two\n"),
    ]);
    expect(draft.unsaved()?.changedOnDisk).toBe(false);

    draft.edit("three\n", "two\n");
    expect(confirmProjectFileQueryData(environmentId, "/repo", "lost.md", "two\n")).toBe(false);
    expect(draft.unsaved()?.replaces).toEqual([fileContentRevision("two\n")]);
  });
});
