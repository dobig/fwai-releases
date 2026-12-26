// fwai: the cards that wait on the user's answer, drawn like the thread's own approval card: an
// icon that tells approvals (shield), permission and vault requests (key) and the AI's questions
// (question mark) apart, then the title. The answers stay stacked, the main one first.
import { msg, T, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { View, type ViewProps } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

export type FwaiDecisionKind = "approval" | "permission" | "question";

const SYMBOLS = {
  approval: { name: "shield", tint: "accent-warning-foreground" },
  permission: { name: "key", tint: "accent-warning-foreground" },
  question: { name: "questionmark.circle", tint: "accent-primary-text" },
} satisfies Record<FwaiDecisionKind, { name: AppSymbolName; tint: string }>;

export const FWAI_DECISION_COPY = {
  aiQuestion: msg({ context: "label on a question an AI asks the user" })`AI question`,
};

/** The thread approval card's frame. */
export const FWAI_DECISION_CARD_CLASS_NAME =
  "gap-2.5 rounded-[20px] border border-border bg-card-alt p-4";

export function FwaiDecisionCard(props: ViewProps & { readonly className?: string }) {
  const { className, ...rest } = props;
  return <View {...rest} className={cn(FWAI_DECISION_CARD_CLASS_NAME, className)} />;
}

export function FwaiDecisionIcon(props: {
  readonly kind: FwaiDecisionKind;
  readonly size?: number;
}) {
  const symbol = SYMBOLS[props.kind];
  return <SymbolView name={symbol.name} size={props.size ?? 15} tintColorClassName={symbol.tint} />;
}

/** The small label over the thread approval card's title, with the kind's icon. */
export function FwaiDecisionLabel(props: {
  readonly kind: FwaiDecisionKind;
  readonly children: ReactNode;
}) {
  return (
    <View className="flex-row items-center gap-1.5">
      <FwaiDecisionIcon kind={props.kind} size={13} />
      <Text
        className="min-w-0 shrink font-t3-bold text-2xs uppercase tracking-[1.1px] text-foreground-secondary"
        numberOfLines={1}
      >
        {props.children}
      </Text>
    </View>
  );
}

/** A title with the kind's icon in front, for cards whose title says what is asked. */
export function FwaiDecisionTitle(props: {
  readonly kind: FwaiDecisionKind;
  readonly children: ReactNode;
  readonly aside?: string | null;
  readonly trailing?: ReactNode;
}) {
  return (
    <View className="flex-row items-start gap-2">
      <View className="pt-0.5">
        <FwaiDecisionIcon kind={props.kind} size={17} />
      </View>
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="font-t3-bold text-base text-foreground">{props.children}</Text>
        {props.aside === undefined || props.aside === null || props.aside === "" ? null : (
          <Text className="font-sans text-xs text-foreground-muted" numberOfLines={1}>
            {props.aside}
          </Text>
        )}
      </View>
      {props.trailing}
    </View>
  );
}

/** At the top of the composer's question card. */
export function FwaiAiQuestionLabel() {
  const m = useMessages();
  return <FwaiDecisionLabel kind="question">{m(FWAI_DECISION_COPY.aiQuestion)}</FwaiDecisionLabel>;
}

/** Above the thread approval card's title (PendingApprovalCard.tsx). */
export function FwaiApprovalLabel() {
  return (
    <FwaiDecisionLabel kind="approval">
      <T>Approval needed</T>
    </FwaiDecisionLabel>
  );
}
