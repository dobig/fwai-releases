// fwai: a thread with an unread reply gets a catalog entry of its own, so its wording can differ
// from the "Completed" it would share with task statuses.
import { msg, type Msg } from "gt-react";

const COMPLETED = msg("Completed");
const UNREAD_REPLY = msg({ context: "thread status: unread reply" })`Completed`;

export const threadStatusLabel = (label: string): string | Msg =>
  label === COMPLETED ? UNREAD_REPLY : label;
