// fwai: desktop only. While a cloud environment's command runs on this computer, a small notice
// says so wherever the app is; the switch to stop them lives in Settings.
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { part, plural, useGT } from "gt-react";
import { TerminalIcon } from "lucide-react";

import { fwaiLocalTarget } from "./localExecState";

export function FwaiLocalExecRunningNotice({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const result = useAtomValue(fwaiLocalTarget.localDevice({ environmentId, input: {} }));
  const count = AsyncResult.isSuccess(result) ? result.value.runningExecutions : 0;
  if (count === 0) return null;
  return (
    <div
      role="status"
      className="pointer-events-none fixed top-2 left-1/2 z-50 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-popover px-3 py-1 text-xs text-foreground shadow-sm"
    >
      <TerminalIcon aria-hidden className="size-3.5 text-muted-foreground" />
      {gt`${plural(
        { count },
        {
          one: "A cloud command is running on this computer",
          other: part`${{ count }} cloud commands are running on this computer`,
        },
      )}`}
    </div>
  );
}
