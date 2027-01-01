// fwai: on the details button while its card is away: something waits for the user, or failed.
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { T } from "gt-react";

import { cn } from "../../lib/utils";
import { botJobs } from "./botJobsState";
import { JOB_DOT } from "./JobLook";

export function BotJobsDot({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const waiting = useAtomValue(
    botJobs.listAtom(environmentId),
    (list) => (list?.counts.waiting_for_user ?? 0) > 0,
  );
  const failed = useAtomValue(
    botJobs.listAtom(environmentId),
    (list) => (list?.counts.error ?? 0) > 0,
  );
  if (!waiting && !failed) return null;
  return (
    <>
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute -top-0.5 -right-0.5 z-10 size-2 rounded-full",
          JOB_DOT[waiting ? "waiting_for_user" : "error"],
        )}
      />
      <span className="sr-only">{waiting ? <T>Jobs waiting for you</T> : <T>A job failed</T>}</span>
    </>
  );
}
