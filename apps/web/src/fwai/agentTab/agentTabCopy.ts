// fwai: the Agent tab's copy (dobig/fwai_code#757): toggle, sidebar, its page and the home switch.
import { msg } from "gt-react";

export const AGENT_TAB_COPY = {
  tab: msg({
    context: "navigation toggle beside Threads and Messages, the personal agent and its tasks",
  })`Agent`,
  conversation: msg({
    context: "row that opens the conversation with your personal agent",
  })`Personal agent`,
  waiting: msg({ context: "group of tasks and requests that need the user" })`Waiting for you`,
  running: msg({ context: "group of tasks still at work" })`Running`,
  done: msg({ context: "group of tasks that finished lately" })`Recently done`,
  noTasks: msg("No tasks yet"),
  offline: msg({ context: "a computer that is not connected" })`Offline`,
  offTitle: msg("Your personal agent is off"),
  offDescription: msg("Turn it on to hand it tasks and answer colleagues’ requests."),
  turnOn: msg({ context: "button, turns the personal agent on" })`Turn on`,
  settings: msg({ context: "button, opens Settings → Agent" })`Agent settings`,
  homeSetting: msg("Use Agent as home page"),
} as const;
