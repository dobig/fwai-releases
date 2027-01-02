// fwai: the conversation one of fwai Bot's jobs is opened in.
import type { FwaiJobSummary, MessageId, ThreadId } from "@t3tools/contracts";

export type FwaiJobPlace =
  | { readonly kind: "owner"; readonly threadId: ThreadId }
  | {
      readonly kind: "window";
      /** The reply that asked about it last, one that still waits first; null: the window's end. */
      readonly messageId: MessageId | null;
      /** It had an owner whose thread is no longer there. */
      readonly ownerGone: boolean;
    };

export function jobPlace(job: Pick<FwaiJobSummary, "owner" | "windowQuestions">): FwaiJobPlace {
  const { owner, windowQuestions: asked = [] } = job;
  // What is known of a thread that is there names its provider.
  if (owner?.providerInstanceId !== undefined) return { kind: "owner", threadId: owner.threadId };
  const last = asked.findLast(({ status }) => status === "open") ?? asked.at(-1);
  return { kind: "window", messageId: last?.messageId ?? null, ownerGone: owner !== null };
}

let looks = 0;

/**
 * Where a click leads now. The list hears of a deleted thread a moment late, so an owner that is
 * not among the app's threads is asked for first. Null once the user did something else.
 */
export async function jobPlaceNow<Job extends Parameters<typeof jobPlace>[0]>(
  job: Job,
  look: {
    /** Whether the app's own list of threads has it; archived and older ones it leaves out too. */
    readonly isListed: (threadId: ThreadId) => boolean;
    /** The job as its computer has it; null when that cannot be asked. */
    readonly read: () => Promise<Parameters<typeof jobPlace>[0] | null>;
    /** Whether the user has gone on to something else since the click. */
    readonly hasMovedOn?: () => boolean;
  },
): Promise<FwaiJobPlace | null> {
  looks += 1;
  const mine = looks;
  const known = jobPlace(job);
  if (known.kind === "window" || look.isListed(known.threadId)) return known;
  const now = await look.read();
  if (mine !== looks || look.hasMovedOn?.() === true) return null;
  return now === null ? known : jobPlace(now);
}
