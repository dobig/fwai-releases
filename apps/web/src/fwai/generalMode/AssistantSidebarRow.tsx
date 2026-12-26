import { useAtomValue } from "@effect/atom-react";
import { requestsAwaitingDecision } from "@t3tools/client-runtime/sharing/personal-agent";
import { useRouter } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import { BotMessageSquareIcon } from "lucide-react";

import { openPersonalAgent } from "../../components/personalAgent/openPersonalAgent";
import { cn } from "../../lib/utils";
import { personalAgent } from "../../state/personalAgent";

/** General mode's personal assistant, pinned above the search while it is on. */
export function AssistantSidebarRow({ active }: { readonly active: boolean }) {
  const gt = useGT();
  const router = useRouter();
  const { agent, inbox } = useAtomValue(personalAgent.stateValueAtom);
  if (agent === null) return null;
  const count = requestsAwaitingDecision(inbox).length;
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      onClick={() => void openPersonalAgent(router)}
      className={cn(
        "mb-1.5 flex min-h-14 w-full cursor-pointer items-center gap-3 rounded-lg border border-transparent px-2.5 py-2 text-left text-sidebar-foreground hover:bg-sidebar-row-hover",
        active && "border-border bg-sidebar-row-active",
      )}
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
        <BotMessageSquareIcon aria-hidden className="size-5" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium text-sm">{gt`Personal assistant`}</span>
        <span
          className={cn(
            "truncate text-xs",
            count > 0 ? "text-info" : "text-sidebar-muted-foreground",
          )}
        >
          {count > 0
            ? gt`${plural({ count }, { one: part`${{ count }} request waiting for you`, other: part`${{ count }} requests waiting for you` })}`
            : gt`What can I help you with?`}
        </span>
      </span>
    </button>
  );
}
