// fwai: Focus's one input. It sends only to a target the user named (by `@`, a project in the bar
// or a card's Reply); a project with active tasks asks which task, or a new one, before sending.
import type { FocusEnvironment, FocusTask } from "@t3tools/client-runtime/fwai/focus/focusClassify";
import {
  focusProjectTargets,
  type FocusTarget,
  type FocusTargetResolution,
} from "@t3tools/client-runtime/fwai/focus/focusTarget";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { ArrowUpIcon, AtSignIcon, FolderIcon, MessageSquareIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";

import { ComposerSurface } from "../../components/chat/ComposerSurface";
import { composerRequiresModifier } from "../../composer-logic";
import { Button } from "../../components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ChatComposerDraft } from "../chat/ChatComposerDraft";
import { ChatComposerMain, ChatSendButton } from "../chat/chatComposerParts";
import { failureText } from "./FocusDecisionCards";
import type { FocusSendTarget, useFocusActions } from "./focusActions";
import { FOCUS_COPY, focusCount } from "./focusCopy";
import { targetQuery } from "./focusView";

const NEW_TASK = "new";
/** Rows of each kind the `@` picker lists. */
const PICKER_ROWS = 6;

interface PickerRow {
  readonly key: string;
  readonly kind: "project" | "task";
  readonly label: string;
  readonly target: FocusTarget;
}

export function FocusComposer(props: {
  readonly target: FocusTarget | null;
  readonly onTarget: (target: FocusTarget | null) => void;
  readonly resolution: FocusTargetResolution;
  readonly tasks: ReadonlyArray<FocusTask>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly environments: ReadonlyArray<FocusEnvironment>;
  readonly send: ReturnType<typeof useFocusActions>["send"];
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const sendShortcut = useClientSettings((settings) => settings.sendShortcut);
  const [draft, setDraft] = useState("");
  const [caret, setCaret] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [highlighted, setHighlighted] = useState(0);
  // The task picked for a project target, keyed by that target so a new target starts unpicked.
  const [choice, setChoice] = useState<{ readonly target: string; readonly value: string } | null>(
    null,
  );
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<{
    readonly ref: ScopedThreadRef;
    readonly title: string;
  } | null>(null);

  const projectTargets = focusProjectTargets(props.projects, props.environments);
  const targetKey = props.target === null ? null : JSON.stringify(props.target);
  const picked = choice !== null && choice.target === targetKey ? choice.value : null;

  const query = targetQuery(draft, caret);
  const pickerOpen = query !== null && dismissed !== `${caret}:${draft}`;
  const needle = query?.query.toLocaleLowerCase() ?? "";
  const matches = (label: string) => label.toLocaleLowerCase().includes(needle);
  const rows: ReadonlyArray<PickerRow> = pickerOpen
    ? [
        ...projectTargets
          .filter((project) => matches(project.title))
          .slice(0, PICKER_ROWS)
          .map((project) => ({
            key: `project:${project.environmentId}:${project.projectId}`,
            kind: "project" as const,
            label:
              project.environmentName === null
                ? project.title
                : `${project.title} · ${project.environmentName}`,
            target: {
              kind: "project" as const,
              environmentId: project.environmentId,
              projectId: project.projectId,
            },
          })),
        ...props.tasks
          .filter((task) => matches(task.title))
          .slice(0, PICKER_ROWS)
          .map((task) => ({
            key: `task:${task.key}`,
            kind: "task" as const,
            label: task.title,
            target: { kind: "task" as const, ref: task.ref },
          })),
      ]
    : [];
  const active = rows.length === 0 ? 0 : Math.min(highlighted, rows.length - 1);

  const targetLabel = (() => {
    const target = props.target;
    if (target === null) return null;
    if (target.kind === "task") {
      return props.tasks.find((task) => task.key === threadKey(target.ref))?.title ?? null;
    }
    const project = projectTargets.find(
      (candidate) =>
        candidate.environmentId === target.environmentId &&
        candidate.projectId === target.projectId,
    );
    if (project === undefined) return null;
    return project.environmentName === null
      ? project.title
      : `${project.title} · ${project.environmentName}`;
  })();

  const sendTarget: FocusSendTarget | null = (() => {
    const resolution = props.resolution;
    if (resolution.kind === "send" || resolution.kind === "newTask") return resolution;
    if (resolution.kind !== "choose" || picked === null) return null;
    if (picked === NEW_TASK) return { kind: "newTask", ...resolution.newTask };
    const task = resolution.candidates.find((candidate) => candidate.key === picked);
    return task === undefined ? null : { kind: "send", ref: task.ref };
  })();
  const canSend = sendTarget !== null && draft.trim().length > 0 && !sending;

  const pickRow = (row: PickerRow) => {
    if (query === null) return;
    const next = draft.slice(0, query.start) + draft.slice(caret).replace(/^\s+/, "");
    setDraft(next);
    setCaret(query.start);
    props.onTarget(row.target);
    setHighlighted(0);
    const textarea = textareaRef.current;
    if (textarea !== null) {
      textarea.focus();
      queueMicrotask(() => textarea.setSelectionRange(query.start, query.start));
    }
  };

  const openPicker = () => {
    const textarea = textareaRef.current;
    const at = textarea?.selectionStart ?? draft.length;
    const before = draft.slice(0, at);
    const insert = before.length === 0 || /\s$/.test(before) ? "@" : " @";
    setDraft(before + insert + draft.slice(at));
    setCaret(at + insert.length);
    setDismissed(null);
    if (textarea !== null) {
      textarea.focus();
      queueMicrotask(() => textarea.setSelectionRange(at + insert.length, at + insert.length));
    }
  };

  const submit = async () => {
    const sent = draft;
    const text = sent.trim();
    if (!canSend || sendTarget === null) return;
    setSending(true);
    setError(null);
    const result = await props.send(sendTarget, text);
    setSending(false);
    if (result._tag !== "Success") {
      setError(failureText(result, m));
      return;
    }
    // Text typed while the message was on its way stays.
    if ((textareaRef.current?.value ?? sent) === sent) {
      setDraft("");
      setCaret(0);
    }
    setReceipt({
      ref: result.value,
      title:
        sendTarget.kind === "send"
          ? (props.tasks.find((task) => task.key === threadKey(sendTarget.ref))?.title ??
            targetLabel ??
            "")
          : (targetLabel ?? text.slice(0, 60)),
    });
  };

  const syncCaret = (event: { readonly currentTarget: HTMLTextAreaElement }) =>
    setCaret(event.currentTarget.selectionStart);

  return (
    <div className="shrink-0 px-4 pt-2 pb-4">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-1.5">
        {error !== null ? (
          <p role="alert" className="px-1 text-xs text-destructive-foreground">
            {error}
          </p>
        ) : receipt !== null ? (
          <button
            type="button"
            className="cursor-pointer self-start truncate px-1 text-xs text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:underline"
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(receipt.ref),
              })
            }
          >
            {m(focusCount.sentTo(receipt.title))}
          </button>
        ) : null}
        <ComposerSurface.Shell className="max-w-2xl">
          <ComposerSurface.Host>
            <form
              className="relative z-10 flex flex-col"
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <ChatComposerMain
                above={
                  pickerOpen ? (
                    <div
                      role="listbox"
                      aria-label={m(FOCUS_COPY.targets)}
                      className="absolute inset-x-2 bottom-full z-20 mb-2 max-h-72 overflow-y-auto rounded-lg border border-border bg-popover p-1 text-sm text-popover-foreground shadow-md"
                    >
                      {rows.length === 0 ? (
                        <p className="px-2 py-1.5 text-muted-foreground">
                          {m(FOCUS_COPY.noTargets)}
                        </p>
                      ) : (
                        rows.map((row, index) => {
                          const firstOfKind = index === 0 || rows[index - 1]!.kind !== row.kind;
                          const Icon = row.kind === "project" ? FolderIcon : MessageSquareIcon;
                          return (
                            <div key={row.key}>
                              {firstOfKind ? (
                                <p className="px-2 pt-1.5 pb-1 text-xs text-muted-foreground">
                                  {m(
                                    row.kind === "project" ? FOCUS_COPY.projects : FOCUS_COPY.tasks,
                                  )}
                                </p>
                              ) : null}
                              <button
                                type="button"
                                role="option"
                                aria-selected={index === active}
                                className={cn(
                                  "flex min-h-8 w-full items-center gap-2 rounded-sm px-2 text-left text-sm outline-none",
                                  index === active ? "bg-accent" : "hover:bg-accent",
                                )}
                                // Keeps the caret in the textarea.
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={() => pickRow(row)}
                              >
                                <Icon
                                  aria-hidden
                                  className="size-4 shrink-0 text-muted-foreground"
                                />
                                <span className="min-w-0 flex-1 truncate">{row.label}</span>
                              </button>
                            </div>
                          );
                        })
                      )}
                    </div>
                  ) : null
                }
                leading={
                  targetLabel !== null ? (
                    <span className="flex min-w-0 items-center gap-0.5 rounded-full bg-accent ps-2.5 text-xs">
                      <span className="max-w-48 truncate">{targetLabel}</span>
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={m(FOCUS_COPY.clearTarget)}
                        onClick={() => props.onTarget(null)}
                      >
                        <XIcon />
                      </Button>
                    </span>
                  ) : (
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={openPicker}
                    >
                      <AtSignIcon />
                      {m(FOCUS_COPY.chooseTarget)}
                    </Button>
                  )
                }
                controls={
                  props.resolution.kind === "choose" ? (
                    <Select
                      value={picked}
                      onValueChange={(value) => {
                        if (value !== null && targetKey !== null) {
                          setChoice({ target: targetKey, value });
                        }
                      }}
                    >
                      <SelectTrigger
                        size="sm"
                        className="max-w-56"
                        aria-label={m(FOCUS_COPY.chooseTask)}
                      >
                        <SelectValue>
                          {(value: string | null) =>
                            value === null
                              ? m(FOCUS_COPY.chooseTask)
                              : value === NEW_TASK
                                ? m(FOCUS_COPY.newTask)
                                : ((props.resolution.kind === "choose"
                                    ? props.resolution.candidates.find(
                                        (candidate) => candidate.key === value,
                                      )?.title
                                    : null) ?? m(FOCUS_COPY.chooseTask))
                          }
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="end" alignItemWithTrigger={false}>
                        <SelectItem hideIndicator value={NEW_TASK}>
                          {m(FOCUS_COPY.newTask)}
                        </SelectItem>
                        {props.resolution.candidates.map((candidate) => (
                          <SelectItem key={candidate.key} hideIndicator value={candidate.key}>
                            {candidate.title}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  ) : null
                }
                send={
                  <ChatSendButton label={m(FOCUS_COPY.send)} disabled={!canSend}>
                    <ArrowUpIcon className="size-4" />
                  </ChatSendButton>
                }
                editor={
                  <ChatComposerDraft
                    textareaRef={textareaRef}
                    candidates={[]}
                    rows={1}
                    aria-label={m(FOCUS_COPY.placeholder)}
                    placeholder={m(FOCUS_COPY.placeholder)}
                    value={draft}
                    onChange={(event) => {
                      setDraft(event.target.value);
                      setCaret(event.target.selectionStart);
                      setHighlighted(0);
                      setReceipt(null);
                      setError(null);
                    }}
                    onSelect={syncCaret}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (pickerOpen && rows.length > 0) {
                        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                          event.preventDefault();
                          const step = event.key === "ArrowDown" ? 1 : rows.length - 1;
                          setHighlighted((active + step) % rows.length);
                          return;
                        }
                        if (event.key === "Enter" || event.key === "Tab") {
                          event.preventDefault();
                          pickRow(rows[active]!);
                          return;
                        }
                      }
                      if (pickerOpen && event.key === "Escape") {
                        event.preventDefault();
                        setDismissed(`${caret}:${draft}`);
                        return;
                      }
                      if (event.key !== "Enter" || event.shiftKey) return;
                      const modifier = event.metaKey || event.ctrlKey;
                      if (composerRequiresModifier(sendShortcut, draft) && !modifier) return;
                      event.preventDefault();
                      void submit();
                    }}
                  />
                }
              />
            </form>
          </ComposerSurface.Host>
        </ComposerSurface.Shell>
      </div>
    </div>
  );
}
