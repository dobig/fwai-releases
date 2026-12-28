// fwai: Focus's cards. A routine approval group is answered in one tap after its card shows every
// command in full; risky approvals keep the thread's own approval card; anything Focus cannot
// answer in place is one row that opens the thread.
import type { FocusApprovalCard } from "@t3tools/client-runtime/fwai/focus/focusDecisions";
import type { FocusApprovalGroup } from "@t3tools/client-runtime/fwai/focus/focusApprovals";
import type { FocusAttention, FocusReason } from "@t3tools/client-runtime/fwai/focus/focusClassify";
import type { FocusBatchDecision } from "@t3tools/client-runtime/fwai/focus/focusBatch";
import type {
  ThreadPendingUserInput,
  ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import type {
  ProviderApprovalDecision,
  RuntimeRequestId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";

import type { AppSymbolName } from "../../components/ui/AppSymbol";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { PendingApprovalCard } from "../../features/threads/PendingApprovalCard";
import {
  FwaiAiQuestionLabel,
  FwaiApprovalLabel,
  FWAI_DECISION_CARD_CLASS_NAME,
} from "../decisionCard/FwaiDecisionCard";
import {
  FOCUS_GROUP_PREVIEW,
  focusGroupLabel,
  focusGroupPreview,
  focusGroupTaskCount,
  focusRequestKey,
} from "./focusRows";

type GT = ReturnType<typeof useGT>;

const CARD = `mx-4 ${FWAI_DECISION_CARD_CLASS_NAME}`;

const titleOf = (attention: FocusAttention) => attention.titlePath.join(" › ");

function ReplyButton(props: { readonly onPress: () => void }) {
  const gt = useGT();
  return (
    <Pressable accessibilityRole="button" hitSlop={8} onPress={props.onPress}>
      <Text className="font-t3-medium text-sm text-primary-text">
        {gt({ context: "button, sends the next message to this task" })`Reply`}
      </Text>
    </Pressable>
  );
}

function CardTitle(props: { readonly title: string; readonly trailing?: ReactNode }) {
  return (
    <View className="flex-row items-center gap-3">
      <Text
        className="min-w-0 flex-1 font-t3-medium text-sm text-foreground-secondary"
        numberOfLines={1}
      >
        {props.title}
      </Text>
      {props.trailing}
    </View>
  );
}

function ErrorLine(props: { readonly text: string | null }) {
  if (props.text === null) return null;
  return (
    <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
      {props.text}
    </Text>
  );
}

function groupTitle(group: FocusApprovalGroup<FocusApprovalCard>, gt: GT) {
  const label = focusGroupLabel(group);
  switch (label.kind) {
    case "command":
      return label.text;
    case "file-read":
      return gt`Read files`;
    case "file-change":
      return gt`Edit files`;
    case "other":
      return gt({ context: "a group of permission requests" })`Approvals`;
  }
}

/**
 * A routine group: what its commands share, each distinct command, and one tap for all. Unticked
 * commands live in the screen, so "Approve all" leaves them out too.
 */
export function FocusGroupCard(props: {
  readonly group: FocusApprovalGroup<FocusApprovalCard>;
  readonly busy: boolean;
  readonly errors: ReadonlyMap<string, string>;
  readonly excluded: ReadonlySet<string>;
  readonly onToggle: (key: string, included: boolean) => void;
  readonly onAllow: (
    entries: ReadonlyArray<FocusApprovalCard>,
    decision: FocusBatchDecision,
  ) => void;
}) {
  const gt = useGT();
  const { group } = props;
  const [expanded, setExpanded] = useState(false);
  const keyOf = (entry: FocusApprovalCard) => focusRequestKey(entry.ref, entry.approval.requestId);
  const chosen = group.entries.filter((entry) => !props.excluded.has(keyOf(entry)));
  const title = groupTitle(group, gt);
  const { details, wrapTitle } = focusGroupPreview(group, title);
  const tasks = focusGroupTaskCount(group);
  const failure = group.entries.map((entry) => props.errors.get(keyOf(entry))).find(Boolean);
  const count = chosen.length;
  const taskCount = gt`${plural(
    { count: tasks },
    { one: part`${{ count: tasks }} task`, other: part`${{ count: tasks }} tasks` },
  )}`;
  return (
    <View className={CARD}>
      <FwaiApprovalLabel />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title}, ${taskCount}`}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => !value)}
        className="flex-row items-center gap-2"
      >
        <SymbolView
          name={group.requestKind === "command" ? "terminal" : "doc.text"}
          size={15}
          tintColorClassName="accent-icon-muted"
        />
        <Text
          selectable={wrapTitle}
          className="min-w-0 flex-1 font-mono text-sm text-foreground"
          numberOfLines={wrapTitle && !expanded ? undefined : 1}
        >
          {title}
        </Text>
        <Text className="text-xs text-foreground-muted">{taskCount}</Text>
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={12}
          tintColorClassName="accent-icon-muted"
        />
      </Pressable>
      {expanded ? (
        <View className="gap-2">
          {group.entries.map((entry) => {
            const checked = !props.excluded.has(keyOf(entry));
            return (
              <Pressable
                key={keyOf(entry)}
                accessibilityRole="checkbox"
                accessibilityLabel={`${entry.approval.detail ?? ""}, ${titleOf(entry.attention)}`}
                accessibilityState={{ checked }}
                onPress={() => props.onToggle(keyOf(entry), !checked)}
                className="flex-row gap-2.5"
              >
                <SymbolView
                  name={checked ? "checkmark.circle.fill" : "circle"}
                  size={18}
                  tintColorClassName={checked ? "accent-primary-text" : "accent-icon-muted"}
                />
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text selectable className="font-mono text-xs leading-normal text-foreground">
                    {entry.approval.detail}
                  </Text>
                  <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                    {titleOf(entry.attention)}
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </View>
      ) : (
        <View className="gap-1">
          {details.slice(0, FOCUS_GROUP_PREVIEW).map((detail) => (
            <Text
              key={detail}
              selectable
              className="font-mono text-xs leading-normal text-foreground-secondary"
            >
              {detail}
            </Text>
          ))}
          {details.length > FOCUS_GROUP_PREVIEW ? (
            <Text className="text-xs text-foreground-muted">
              {gt({ context: "more items not listed" })`+${{
                count: details.length - FOCUS_GROUP_PREVIEW,
              }}`}
            </Text>
          ) : null}
        </View>
      )}
      <ErrorLine text={failure ?? null} />
      <View className="flex-row flex-wrap gap-2">
        <Button
          size="compact"
          tone="primary"
          label={gt({ context: "button, approves this many commands once" })`Approve ${{ count }}`}
          loading={props.busy}
          disabled={props.busy || count === 0}
          onPress={() => props.onAllow(chosen, "accept")}
        />
        {group.allowsSession ? (
          <Button
            size="compact"
            label={gt`Always allow this session`}
            disabled={props.busy || count === 0}
            onPress={() => props.onAllow(chosen, "acceptForSession")}
          />
        ) : null}
      </View>
    </View>
  );
}

/** A risky or unusual approval: the thread's own card, with the task above it. */
export function FocusApprovalSingle(props: {
  readonly card: FocusApprovalCard;
  readonly responding: boolean;
  readonly error: string | null;
  readonly onRespond: (
    ref: ScopedThreadRef,
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
  /** Absent when this session may not message the task. */
  readonly onReply?: () => void;
}) {
  const { card } = props;
  return (
    <View className="mx-4 gap-2">
      <View className="px-1">
        <CardTitle
          title={titleOf(card.attention)}
          trailing={props.onReply ? <ReplyButton onPress={props.onReply} /> : undefined}
        />
      </View>
      <PendingApprovalCard
        canOperateThread={card.access.canRespond}
        approval={card.approval}
        respondingApprovalId={props.responding ? card.approval.requestId : null}
        onRespond={(requestId, decision) => props.onRespond(card.ref, requestId, decision)}
      />
      <View className="px-1">
        <ErrorLine text={props.error} />
      </View>
    </View>
  );
}

/** A single question of a few choices, answered with one tap. */
export function FocusChoiceCard(props: {
  readonly attention: FocusAttention;
  readonly userInput: ThreadPendingUserInput;
  readonly question: ThreadUserInputQuestion;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onAnswer: (value: string) => void;
  /** Absent when this session may not message the task. */
  readonly onReply?: () => void;
}) {
  const [chosen, setChosen] = useState<string | null>(null);
  return (
    <View className={CARD}>
      <FwaiAiQuestionLabel />
      <CardTitle
        title={titleOf(props.attention)}
        trailing={props.onReply ? <ReplyButton onPress={props.onReply} /> : undefined}
      />
      <Text className="font-t3-medium text-base text-foreground">{props.question.question}</Text>
      <View className="flex-row flex-wrap gap-2">
        {props.question.options.map((option) => {
          const value = option.value ?? option.label;
          return (
            <Button
              key={value}
              size="compact"
              label={option.label}
              loading={props.busy && chosen === value}
              disabled={props.busy}
              onPress={() => {
                setChosen(value);
                props.onAnswer(value);
              }}
            />
          );
        })}
      </View>
      <ErrorLine text={props.error} />
    </View>
  );
}

function reasonGlyph(reason: FocusReason): AppSymbolName {
  switch (reason) {
    case "approval":
      return "terminal";
    case "question":
    case "asyncQuestion":
      return "questionmark.bubble";
    case "userOnlyInput":
      return { ios: "lock", android: "lock" };
    case "signIn":
      return "person.crop.circle.badge.exclamationmark.fill";
    case "plan":
      return "list.bullet.indent";
    case "ownerReview":
      return "person.2";
    case "failed":
      return "exclamationmark.triangle";
    case "stuck":
    case "rateLimited":
      return "clock";
    case "userAction":
    case "openThread":
      return "arrow.right.circle";
  }
}

function reasonText(reason: FocusReason, gt: GT): string {
  switch (reason) {
    case "approval":
      return gt`Waiting for approval`;
    case "question":
    case "asyncQuestion":
      return gt`Has a question`;
    case "userOnlyInput":
      return gt`Needs a secret or link from you`;
    case "signIn":
      return gt`Needs sign-in`;
    case "plan":
      return gt`Plan ready to run`;
    case "ownerReview":
      return gt`Messages or shares to review`;
    case "failed":
      return gt({ context: "a task's run ended with an error" })`Failed`;
    case "stuck":
      return gt`No progress for 20 minutes`;
    case "rateLimited":
      return gt`Usage limit reached`;
    case "userAction":
    case "openThread":
      return gt`Needs you in the thread`;
  }
}

/** One line: the task, why it waits, and the way into its thread. */
export function FocusTaskRow(props: {
  readonly attention: FocusAttention;
  /** A question that needs the thread: its header in place of the reason. */
  readonly question?: string;
  /** This session may answer that question: the row offers Answer. */
  readonly answerable?: boolean;
  readonly onOpen: () => void;
  readonly onReply?: () => void;
}) {
  const gt = useGT();
  const { attention } = props;
  const reason = props.question ?? reasonText(attention.reason, gt);
  return (
    <View className="mx-4 flex-row items-center gap-3 rounded-[20px] border border-border bg-card-alt px-4 py-3">
      <SymbolView
        name={reasonGlyph(attention.reason)}
        size={17}
        tintColorClassName={
          attention.reason === "failed" ? "accent-danger-foreground" : "accent-icon-muted"
        }
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${titleOf(attention)}, ${reason}`}
        onPress={props.onOpen}
        className="min-w-0 flex-1 gap-0.5"
      >
        <Text className="font-t3-medium text-base text-foreground" numberOfLines={1}>
          {titleOf(attention)}
        </Text>
        <Text className="text-sm text-foreground-muted" numberOfLines={1}>
          {reason}
        </Text>
      </Pressable>
      {props.onReply ? <ReplyButton onPress={props.onReply} /> : null}
      {props.question !== undefined && props.answerable === true ? (
        <Button
          size="compact"
          label={gt({ context: "button, opens the thread to answer its question" })`Answer`}
          onPress={props.onOpen}
        />
      ) : (
        <SymbolView name="chevron.right" size={13} tintColorClassName="accent-icon-muted" />
      )}
    </View>
  );
}
