// fwai: under the notice that a colleague answered, in the personal agent's window: what they
// wrote, read from the account's sent requests. The agent never gets those words.
import { useAtomValue } from "@effect/atom-react";
import {
  agentOutcome,
  agentOutcomeIsBehind,
  agentOutcomeRequestId,
} from "@t3tools/client-runtime/fwai/agent-outcome-notice";
import { useSyncLayout } from "@legendapp/list/react";
import { T, useGT } from "gt-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";
import { personalAgent } from "../state/personalAgent";
import { useAtomCommand } from "../state/use-atom-command";

/** Longer answers start folded. */
const FOLDED_LINES = 8;
const FOLDED_CHARS = 600;

const isLong = (text: string) =>
  text.length > FOLDED_CHARS || text.split("\n", FOLDED_LINES + 1).length > FOLDED_LINES;

/** `row` is the notice's own row, which stands alone for any other item. */
export function FwaiAgentOutcome({
  item,
  row,
}: {
  readonly item:
    | { readonly type: string; readonly id: string; readonly threadId: string }
    | undefined;
  readonly row: ReactNode;
}) {
  const requestId = item === undefined ? null : agentOutcomeRequestId(item);
  if (requestId === null) return row;
  return (
    <div className="flex flex-col gap-1">
      {row}
      <ColleagueAnswer key={requestId} requestId={requestId} />
    </div>
  );
}

function ColleagueAnswer({ requestId }: { readonly requestId: string }) {
  const gt = useGT();
  const { outbox, loaded } = useAtomValue(personalAgent.stateValueAtom);
  const request = outbox.find((entry) => entry.id === requestId);
  const refresh = useAtomCommand(personalAgent.refresh, { reportFailure: false });
  const asked = useRef(false);
  const behind = agentOutcomeIsBehind(request, loaded);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the notice can arrive before the relay's list is read again; reads it once
  useEffect(() => {
    if (!behind || asked.current) return;
    asked.current = true;
    void refresh();
  }, [behind, refresh]);
  const [open, setOpen] = useState(false);
  const syncLayout = useSyncLayout();
  const outcome = agentOutcome(request);
  if (outcome === null) return null;
  const long = isLong(outcome.text);
  return (
    <section
      aria-label={outcome.kind === "reply" ? gt`Your colleague's answer` : gt`Why they declined`}
      className="ml-6 flex flex-col items-start gap-1 border-l-2 pl-3 text-sm"
    >
      <p className={cn("whitespace-pre-wrap wrap-anywhere", long && !open && "line-clamp-8")}>
        {outcome.text}
      </p>
      {long ? (
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
            syncLayout();
          }}
        >
          {open ? <T>Show less</T> : <T>Show all</T>}
        </Button>
      ) : null}
    </section>
  );
}
