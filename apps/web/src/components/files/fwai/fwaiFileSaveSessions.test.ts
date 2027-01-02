import { EnvironmentId, ProjectWriteFileError } from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fwaiFileContentRevision";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { createFileSaveSessions, type FileSaveTarget } from "../fileSaveSessions";
import {
  clearProjectFileQueryData,
  confirmProjectFileQueryData,
  getUnsavedProjectFile,
  setProjectFileQueryData,
  updateUnsavedProjectFile,
} from "../projectFilesQueryState";
import { canAutosaveFileDraft, persistFileDraft } from "./fwaiFileSaveGuard";

const target: FileSaveTarget = {
  environmentId: EnvironmentId.make("fwai-file-save-sessions-test"),
  cwd: "/repo",
  relativePath: "notes.txt",
};

/** The panel's sessions over a disk that refuses a save based on text it no longer holds. */
function setup() {
  vi.useFakeTimers();
  const disk = { text: "read" as string | null, writes: 0 };
  const reportFailure = vi.fn(() => () => {});
  const onPendingChange = vi.fn();
  const sessions = createFileSaveSessions({
    debounceMs: 500,
    canPersist: canAutosaveFileDraft,
    subscribeWritable: () => () => {},
    persist: (saved, contents) =>
      persistFileDraft(saved, contents, async (_environmentId, input) => {
        const onDisk = disk.text === null ? null : fileContentRevision(disk.text);
        if (input.ifRevisions && (onDisk === null || !input.ifRevisions.includes(onDisk))) {
          return AsyncResult.failure(
            Cause.fail(
              new ProjectWriteFileError({
                cwd: input.cwd,
                relativePath: input.relativePath,
                failure: "changed_on_disk",
              }),
            ),
          );
        }
        disk.text = input.contents;
        disk.writes += 1;
        return AsyncResult.success(undefined);
      }),
    confirm: (saved, contents) =>
      confirmProjectFileQueryData(saved.environmentId, saved.cwd, saved.relativePath, contents),
    reportFailure,
    readUnsaved: (saved) =>
      getUnsavedProjectFile(saved.environmentId, saved.cwd, saved.relativePath)?.data.contents ??
      null,
  });
  const release = sessions.acquire(target, onPendingChange);
  return {
    disk,
    sessions,
    reportFailure,
    onPendingChange,
    /** What the editor does when typing turns the text it shows into `contents`. */
    edit: (contents: string, shown: string) => {
      setProjectFileQueryData(
        target.environmentId,
        target.cwd,
        target.relativePath,
        contents,
        shown,
      );
      sessions.change(target, contents);
    },
    draft: () => getUnsavedProjectFile(target.environmentId, target.cwd, target.relativePath),
    release,
    [Symbol.dispose]: () => {
      release();
      clearProjectFileQueryData(target.environmentId, target.cwd, target.relativePath);
      vi.useRealTimers();
    },
  };
}

describe("file save sessions with the stale-save guard", () => {
  it("keeps the person's text and writes nothing until they choose to save over the file", async () => {
    using h = setup();
    h.edit("read, mine", "read");
    await vi.runAllTimersAsync();
    expect(h.disk.text).toBe("read, mine");

    h.disk.text = "from an agent";
    h.edit("read, mine, more", "read, mine");
    await vi.runAllTimersAsync();
    h.edit("read, mine, more, still", "read, mine, more");
    await vi.runAllTimersAsync();
    expect(h.disk.text).toBe("from an agent");
    expect(h.draft()?.changedOnDisk).toBe(true);
    expect(h.draft()?.data.contents).toBe("read, mine, more, still");
    // The open panel asks instead of a toast.
    expect(h.reportFailure).not.toHaveBeenCalled();

    updateUnsavedProjectFile(target.environmentId, target.cwd, target.relativePath, {
      replaces: null,
    });
    h.sessions.save(target, h.onPendingChange);
    await vi.runAllTimersAsync();
    expect(h.disk.text).toBe("read, mine, more, still");
    expect(h.draft()).toBeNull();
    expect(h.onPendingChange).toHaveBeenLastCalledWith("notes.txt", false);
  });

  it("writes nothing more once the person loads the file and drops their text", async () => {
    using h = setup();
    h.disk.text = null;
    h.edit("read, mine", "read");
    await vi.runAllTimersAsync();
    expect(h.disk.text).toBeNull();
    expect(h.draft()?.changedOnDisk).toBe(true);

    const writes = h.disk.writes;
    h.sessions.discard(target);
    clearProjectFileQueryData(target.environmentId, target.cwd, target.relativePath);
    h.release();
    await vi.runAllTimersAsync();
    expect(h.disk.text).toBeNull();
    expect(h.disk.writes).toBe(writes);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("notes.txt", false);
  });

  it("shows the refusal once nobody holds the file open to ask", async () => {
    using h = setup();
    h.disk.text = "from an agent";
    h.edit("read, mine", "read");
    h.release();
    await vi.runAllTimersAsync();
    expect(h.disk.text).toBe("from an agent");
    expect(h.reportFailure).toHaveBeenCalledOnce();
  });
});
