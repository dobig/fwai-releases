import type { EnvironmentId } from "@t3tools/contracts";
import { T } from "gt-react";

import { Button } from "~/components/ui/button";

import { dropFileDraft, type FilePendingListener, saveOverChangedFile } from "../fileSaveSessions";

/** Asks which text to keep after a save was refused because the file changed on disk. */
export function FwaiFileChangedOnDiskBanner({
  environmentId,
  cwd,
  relativePath,
  canWrite,
  isOverwriting,
  onPendingChange,
  onLoad,
}: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
  readonly canWrite: boolean;
  readonly isOverwriting: boolean;
  readonly onPendingChange: FilePendingListener;
  readonly onLoad: () => void;
}) {
  const target = { environmentId, cwd, relativePath };
  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs"
    >
      <span className="min-w-48 flex-1 text-muted-foreground">
        <T>The file changed on disk while you were editing. Saving replaces that change.</T>
      </span>
      <Button
        size="xs"
        variant="outline"
        disabled={!canWrite || isOverwriting}
        onClick={() => saveOverChangedFile(target, onPendingChange)}
      >
        <T context="verb, save my version of the file over the one on disk">Save</T>
      </Button>
      <Button
        size="xs"
        variant="outline"
        disabled={isOverwriting}
        onClick={() => {
          dropFileDraft(target);
          onPendingChange(relativePath, false);
          onLoad();
        }}
      >
        <T>Load the file and drop my changes</T>
      </Button>
    </div>
  );
}
