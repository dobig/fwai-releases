// fwai: what the tour of fwai Bot's window says. Its words were chosen by the maintainer: nothing is
// added to them, and each client has the same steps.
import { msg } from "gt-i18n";

export const FWAI_BOT_TOUR = {
  /** Who fwai Bot is, also in its own guide and in the invite. */
  meet: {
    title: msg("Meet fwai Bot"),
    text: msg("Your personal AI assistant for tasks and projects."),
  },
  chat: { title: msg("Main window"), text: msg("Message fwai Bot here.") },
  /** A phone has the workbench behind a button; on a computer it is beside the conversation. */
  open: { title: msg("Tap to open the workbench") },
  workbench: {
    title: msg("Workbench"),
    text: msg("See scheduled tasks, today's jobs and ones waiting for you."),
  },
  all: { title: msg("Click > to see all jobs") },
  job: {
    title: { computer: msg("Click a job to see details"), phone: msg("Tap a job to see details") },
  },
  details: { title: msg("Job details"), text: msg("Check progress and answer questions.") },
  start: msg("Get started"),
  continue: msg("Continue tour"),
} as const;
