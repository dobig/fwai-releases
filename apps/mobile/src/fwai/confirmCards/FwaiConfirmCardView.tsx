// fwai: one confirm card, drawn the same above a thread's composer, in the group under its
// request, and in the Inbox: who asked for what, what it needs, the answers, and behind ⓘ the
// tool, its arguments and the AI's own note.
import {
  FWAI_CONFIRM_CARD_COPY,
  fwaiConfirmCardAllowsForRun,
  fwaiConfirmCardDetails,
  fwaiConfirmCardLineItems,
  fwaiConfirmCardTitle,
} from "@t3tools/client-runtime/state/fwai-confirm-cards";
import {
  PUSH_HOOKS_APPROVAL_QUESTION,
  pushHooksApprovalRows,
} from "@t3tools/client-runtime/state/thread-requests";
import type { FwaiConfirmCard, FwaiConfirmCardDecision } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";

export function FwaiConfirmCardView(props: {
  readonly card: FwaiConfirmCard;
  readonly canAnswer: boolean;
  readonly busy: FwaiConfirmCardDecision | null;
  readonly onAnswer: (decision: FwaiConfirmCardDecision) => void;
  /** In place of the card's own title, e.g. the child thread that holds it. */
  readonly title?: ReactNode;
  /** Below the answers, e.g. a way into the thread it waits in. */
  readonly footer?: ReactNode;
}) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const { card } = props;
  const details = fwaiConfirmCardDetails(card, m);
  const disabled = !props.canAnswer || props.busy !== null;
  const detailsLabel = m(FWAI_CONFIRM_CARD_COPY.details);
  return (
    <View className="gap-2 rounded-[20px] border border-warning-border bg-card-alt p-4">
      <View className="flex-row items-center gap-2">
        <Text className="min-w-0 flex-1 font-t3-bold text-base text-foreground">
          {props.title ?? fwaiConfirmCardTitle(card, m)}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={detailsLabel}
          accessibilityState={{ expanded: open }}
          hitSlop={10}
          onPress={() => setOpen((value) => !value)}
        >
          <SymbolView name="info.circle" size={20} tintColorClassName="accent-foreground-muted" />
        </Pressable>
      </View>
      {fwaiConfirmCardLineItems(card, m).map((line) => (
        <Text
          key={line.id}
          selectable
          className={
            line.id === "requester"
              ? "font-sans text-sm leading-5 text-foreground"
              : "font-sans text-sm leading-5 text-foreground-muted"
          }
        >
          {line.text}
        </Text>
      ))}
      {card.pushHooks === undefined ? null : (
        <View className="gap-1.5">
          <Text className="font-sans text-sm text-foreground">
            {m(PUSH_HOOKS_APPROVAL_QUESTION)}
          </Text>
          {pushHooksApprovalRows(card.pushHooks, m).map((row, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- rows never reorder and two hooks may read alike
            <Text key={index} selectable className="font-mono text-xs text-foreground-muted">
              {row.label}: {row.code}
            </Text>
          ))}
        </View>
      )}
      {open ? (
        <View className="gap-1.5 rounded-xl border border-border bg-card p-3">
          <Text className="font-mono text-xs text-foreground-muted">{details.tool}</Text>
          {card.pushHooks === undefined ? (
            <ScrollView className="max-h-48" nestedScrollEnabled>
              <Text selectable className="font-mono text-xs leading-normal text-foreground">
                {details.arguments}
              </Text>
            </ScrollView>
          ) : null}
          {details.cut === null ? null : (
            <Text className="font-sans text-xs text-warning-foreground">{details.cut}</Text>
          )}
          {details.note === null ? null : (
            <Text selectable className="font-sans text-xs italic text-foreground-muted">
              {details.note}
            </Text>
          )}
        </View>
      ) : null}
      <View className="gap-2 pt-0.5">
        <Button
          size="compact"
          tone="primary"
          fullWidth
          label={m(FWAI_CONFIRM_CARD_COPY.approve)}
          loading={props.busy === "approve"}
          disabled={disabled}
          onPress={() => props.onAnswer("approve")}
        />
        {fwaiConfirmCardAllowsForRun(card) ? (
          <Button
            size="compact"
            fullWidth
            label={m(FWAI_CONFIRM_CARD_COPY.approveForRun)}
            loading={props.busy === "approve_for_run"}
            disabled={disabled}
            onPress={() => props.onAnswer("approve_for_run")}
          />
        ) : null}
        <Button
          size="compact"
          tone="danger"
          fullWidth
          label={m(FWAI_CONFIRM_CARD_COPY.deny)}
          loading={props.busy === "deny"}
          disabled={disabled}
          onPress={() => props.onAnswer("deny")}
        />
      </View>
      {props.canAnswer ? null : (
        <Text className="font-sans text-xs text-foreground-muted">
          {m(FWAI_CONFIRM_CARD_COPY.waitingFor)}
        </Text>
      )}
      {props.footer}
    </View>
  );
}
