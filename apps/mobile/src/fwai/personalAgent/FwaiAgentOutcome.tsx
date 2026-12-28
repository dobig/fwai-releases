// fwai: under the notice that a colleague answered, in the personal agent's window: what they
// wrote, read from the account's sent requests. The agent never gets those words.
import { useAtomValue } from "@effect/atom-react";
import {
  agentOutcome,
  agentOutcomeIsBehind,
  agentOutcomeRequestId,
} from "@t3tools/client-runtime/fwai/agent-outcome-notice";
import { useGT } from "gt-react-native";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { personalAgent } from "../../state/personalAgent";
import { useAtomCommand } from "../../state/use-atom-command";

type OutcomeItem = { readonly type: string; readonly id: string; readonly threadId: string };

const FOLDED_LINES = 8;
const FOLDED_CHARS = 400;

/** A work log's row renderer, with the answer added under a notice about one. */
export const withAgentOutcome =
  <Row extends { readonly id: string; readonly projectedItem: { readonly item: OutcomeItem } }>(
    renderRow: (row: Row) => ReactNode,
  ) =>
  (row: Row) => (
    <FwaiAgentOutcome key={row.id} item={row.projectedItem.item} row={renderRow(row)} />
  );

/** `row` is the notice's own row, which stands alone for any other item. */
function FwaiAgentOutcome({ item, row }: { readonly item: OutcomeItem; readonly row: ReactNode }) {
  const requestId = agentOutcomeRequestId(item);
  if (requestId === null) return row;
  return (
    <View className="gap-1">
      {row}
      <ColleagueAnswer key={requestId} requestId={requestId} />
    </View>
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
  const outcome = agentOutcome(request);
  if (outcome === null) return null;
  const long =
    outcome.text.length > FOLDED_CHARS ||
    outcome.text.split("\n", FOLDED_LINES + 1).length > FOLDED_LINES;
  return (
    <View
      accessibilityLabel={
        outcome.kind === "reply" ? gt`Your colleague's answer` : gt`Why they declined`
      }
      className="ml-7 items-start gap-1 border-l-2 border-border pl-3"
    >
      <Text
        selectable
        className="text-sm text-foreground"
        {...(long && !open ? { numberOfLines: FOLDED_LINES } : {})}
      >
        {outcome.text}
      </Text>
      {long ? (
        <Button
          label={open ? gt`Show less` : gt`Show all`}
          size="compact"
          tone="text"
          onPress={() => setOpen(!open)}
        />
      ) : null}
    </View>
  );
}
