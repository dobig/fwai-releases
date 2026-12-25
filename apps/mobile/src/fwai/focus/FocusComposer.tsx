// fwai: Focus's one input. It sends only to a target the user named: a task, or a project and
// then one of its active tasks or a new task. `@` lists targets in place; tasks this session may
// not message, and new tasks in someone else's environment, are never offered.
import type {
  FocusProjectTarget,
  FocusTarget,
  FocusTargetResolution,
} from "@t3tools/client-runtime/fwai/focus/focusTarget";
import type { FocusTask } from "@t3tools/client-runtime/fwai/focus/focusClassify";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, useWindowDimensions, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { ChatComposerPill } from "../chat/chatComposerPill";
import type { FocusModel } from "./focusState";
import { useFocusSend } from "./useFocusSend";

const MENTION = /(?:^|\s)@([^\s@]*)$/;
/** `@` lists at most this many projects, and as many tasks. */
const MENTION_LIMIT = 6;
const PICK_ROW_HEIGHT = 42;

export interface FocusReceipt {
  readonly ref: ScopedThreadRef;
  readonly title: string;
}

type TargetPick =
  | { readonly kind: "project"; readonly target: FocusProjectTarget }
  | { readonly kind: "task"; readonly task: FocusTask };

const lower = (value: string) => value.toLocaleLowerCase();

export function FocusComposer(props: {
  readonly model: FocusModel;
  readonly target: FocusTarget | null;
  readonly targetLabel: string | null;
  readonly resolution: FocusTargetResolution;
  readonly newTask: boolean;
  readonly projectTargets: ReadonlyArray<FocusProjectTarget>;
  readonly tasks: ReadonlyArray<FocusTask>;
  /** Task keys this session may send a message to. */
  readonly messageable: ReadonlySet<string>;
  readonly project: EnvironmentProject | null;
  readonly onTarget: (target: FocusTarget | null) => void;
  readonly onNewTask: () => void;
  readonly onSent: (receipt: FocusReceipt) => void;
}) {
  const gt = useGT();
  // Over the keyboard a full list would reach the header, which takes the touches there.
  const pickMaxHeight = Math.min(PICK_ROW_HEIGHT * 4.5, useWindowDimensions().height * 0.28);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { send, newTaskAllowed, newTaskReady } = useFocusSend(props.model, props.project);
  const { resolution } = props;
  const canMessage = (task: FocusTask) => props.messageable.has(task.key);

  const mention = MENTION.exec(text)?.[1];
  const picks: ReadonlyArray<TargetPick> =
    mention === undefined
      ? []
      : [
          ...props.projectTargets
            .filter((target) => lower(target.title).includes(lower(mention)))
            .slice(0, MENTION_LIMIT)
            .map((target) => ({ kind: "project" as const, target })),
          ...props.tasks
            .filter((task) => canMessage(task) && lower(task.title).includes(lower(mention)))
            .slice(0, MENTION_LIMIT)
            .map((task) => ({ kind: "task" as const, task })),
        ];
  const choose = resolution.kind === "choose" && !props.newTask ? resolution : null;
  const sendsNewTask =
    resolution.kind === "newTask" || (resolution.kind === "choose" && props.newTask);
  const candidates = choose?.candidates.filter(canMessage) ?? [];
  const canSend =
    !sending &&
    text.trim().length > 0 &&
    ((resolution.kind === "send" && props.messageable.has(threadKey(resolution.ref))) ||
      (sendsNewTask && newTaskReady));

  const pick = (choice: TargetPick) => {
    setText((current) => current.replace(/@[^\s@]*$/, "").trimEnd());
    props.onTarget(
      choice.kind === "task"
        ? { kind: "task", ref: choice.task.ref }
        : {
            kind: "project",
            environmentId: choice.target.environmentId,
            projectId: choice.target.projectId,
          },
    );
  };

  const submit = async () => {
    if (!canSend) return;
    setSending(true);
    setError(null);
    const message = text.trim();
    const outcome = await send(resolution, props.newTask, message);
    setSending(false);
    if (!outcome.ok) {
      setError(
        outcome.reason === "noModel"
          ? gt`This project has no default model. Start the task from Threads.`
          : gt`Could not send. Try again.`,
      );
      return;
    }
    setText("");
    const title =
      props.tasks.find(
        (task) =>
          task.ref.environmentId === outcome.ref.environmentId &&
          task.ref.threadId === outcome.ref.threadId,
      )?.title ?? message.split("\n")[0]!;
    props.onSent({ ref: outcome.ref, title });
  };

  return (
    <View className="gap-1.5">
      {picks.length > 0 ? (
        <PickList maxHeight={pickMaxHeight}>
          {picks.map((choice) => (
            <PickRow
              key={choice.kind === "task" ? choice.task.key : JSON.stringify(choice.target)}
              icon={choice.kind === "task" ? "text.bubble" : "folder"}
              title={choice.kind === "task" ? choice.task.title : choice.target.title}
              detail={choice.kind === "project" ? choice.target.environmentName : null}
              onPress={() => pick(choice)}
            />
          ))}
        </PickList>
      ) : null}
      {choose !== null && (candidates.length > 0 || newTaskAllowed) ? (
        <PickList maxHeight={pickMaxHeight}>
          {candidates.map((task) => (
            <PickRow
              key={task.key}
              icon="text.bubble"
              title={task.title}
              detail={null}
              onPress={() => props.onTarget({ kind: "task", ref: task.ref })}
            />
          ))}
          {newTaskAllowed ? (
            <PickRow
              icon="plus"
              title={gt({ context: "starts a new task in the chosen project" })`New task`}
              detail={null}
              onPress={props.onNewTask}
            />
          ) : null}
        </PickList>
      ) : null}
      {props.target !== null && props.targetLabel !== null ? (
        <View className="flex-row items-center gap-2 px-2">
          <SymbolView name="arrow.right" size={13} tintColorClassName="accent-icon-muted" />
          <Text className="min-w-0 shrink text-sm text-foreground-secondary" numberOfLines={1}>
            {sendsNewTask ? gt`${{ project: props.targetLabel }} · New task` : props.targetLabel}
          </Text>
          {resolution.kind === "offline" ? (
            <SymbolView name="wifi.slash" size={12} tintColorClassName="accent-icon-muted" />
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Clear target`}
            hitSlop={10}
            onPress={() => props.onTarget(null)}
          >
            <SymbolView name="xmark.circle.fill" size={16} tintColorClassName="accent-icon-muted" />
          </Pressable>
        </View>
      ) : null}
      <ChatComposerPill
        value={text}
        onChangeText={(value) => {
          setText(value);
          setError(null);
        }}
        placeholder={props.target === null ? gt`Type @ to pick a task or project` : gt`Message`}
        sendLabel={gt`Send`}
        sendIcon="arrow.up"
        canSend={canSend}
        onSend={() => void submit()}
      />
      {error !== null ? (
        <Text accessibilityRole="alert" className="px-2 text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

function PickList(props: { readonly maxHeight: number; readonly children: ReactNode }) {
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      className="rounded-2xl border border-border bg-card"
      style={{ flexGrow: 0, maxHeight: props.maxHeight }}
    >
      {props.children}
    </ScrollView>
  );
}

function PickRow(props: {
  readonly icon: "text.bubble" | "folder" | "plus";
  readonly title: string;
  readonly detail: string | null;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.detail === null ? props.title : `${props.title}, ${props.detail}`}
      onPress={props.onPress}
      className={cn("flex-row items-center gap-2.5 px-3.5 py-2.5 active:bg-row-hover")}
    >
      <SymbolView name={props.icon} size={15} tintColorClassName="accent-icon-muted" />
      <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
        {props.title}
      </Text>
      {props.detail !== null ? (
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {props.detail}
        </Text>
      ) : null}
    </Pressable>
  );
}
