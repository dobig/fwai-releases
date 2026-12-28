// fwai: Focus's copy, shared by its page, sidebar row, palette action and Labs switch.
import type { FocusReason } from "@t3tools/client-runtime/fwai/focus/focusClassify";
import { msg, part, plural, type Msg } from "gt-react";

export const FOCUS_COPY = {
  title: msg({ context: "noun, name of the view that lists everything waiting for you" })`Focus`,
  open: msg({ context: "command palette action, opens the Focus view" })`Open Focus`,
  allowForSession: msg("Always allow this session"),
  answer: msg({ context: "verb, opens a task to answer its question" })`Answer`,
  reply: msg({ context: "verb, sends the next message to this task" })`Reply`,
  settle: msg({ context: "verb, moves a finished task out of the way" })`Settle`,
  settleAll: msg("Settle all"),
  newTask: msg("New task"),
  chooseTask: msg("Choose a task"),
  chooseTarget: msg("Choose where to send"),
  clearTarget: msg("Clear target"),
  placeholder: msg("Type @ to choose a project or task"),
  send: msg({ context: "verb, sends the message" })`Send`,
  offline: msg({ context: "a computer that is not connected" })`Offline`,
  showCommands: msg("Show each command"),
  hideCommands: msg("Hide commands"),
  targets: msg("Projects and tasks"),
  noTargets: msg("No matching project or task"),
  projects: msg("Projects"),
  tasks: msg("Tasks"),
  notAnswered: msg("Not answered."),
  notSettled: msg("Not settled."),
  fileRead: msg("Read files"),
  fileChange: msg("Edit files"),
} as const;

export const focusCount = {
  tasks: (count: number) =>
    msg`${plural({ count }, { one: part`${{ count }} task`, other: part`${{ count }} tasks` })}`,
  running: (count: number) => msg`${{ count }} running`,
  allow: (count: number) => msg`Approve ${{ count }}`,
  allowAll: (count: number) => msg`Approve all ${{ count }}`,
  more: (count: number) => msg`+${{ count }}`,
  completed: (count: number) => msg`Completed · ${{ count }}`,
  failed: (count: number, reason: string) =>
    msg`${plural(
      { count },
      {
        one: part`Couldn't answer 1: ${{ reason }}`,
        other: part`Couldn't answer ${{ count }}: ${{ reason }}`,
      },
    )}`,
  settleFailed: (count: number, reason: string) =>
    msg`${plural(
      { count },
      {
        one: part`Couldn't settle 1: ${{ reason }}`,
        other: part`Couldn't settle ${{ count }}: ${{ reason }}`,
      },
    )}`,
  sentTo: (title: string) => msg`Sent to ${{ title }}`,
  waiting: (count: number) =>
    msg`${plural(
      { count },
      {
        one: part`${{ count }} waiting for you`,
        other: part`${{ count }} waiting for you`,
      },
    )}`,
};

/** One line on a card that is answered in its thread. */
export const FOCUS_REASON_COPY: Readonly<Record<FocusReason, string | Msg>> = {
  approval: msg("Approval needed"),
  question: msg("Question"),
  asyncQuestion: msg("Question"),
  userOnlyInput: msg("Needs your input"),
  userAction: msg("Needs your action"),
  openThread: msg("Waiting in the task"),
  plan: msg("Plan ready to run"),
  signIn: msg("Sign-in needed"),
  ownerReview: msg("Waiting for your review"),
  failed: msg({ context: "a task's run failed" })`Failed`,
  stuck: msg("May be stuck"),
  rateLimited: msg("Usage limit reached"),
};
