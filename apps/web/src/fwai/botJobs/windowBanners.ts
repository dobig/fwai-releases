// fwai: the notices that may stand over the composer in fwai Bot's window. One nobody has thought of
// is not among them: the Bot's own conversation is no place for news of updates, branches or models.
const KEPT = [
  // The Bot cannot work: its computer is away, or its quota is used up.
  "environment-unavailable:",
  "usage-limit-recovery:",
  // What the user just asked for or is about to send.
  "held-composer-send",
  "fresh-session",
  "feedback:",
  "usage-limits",
];

export const keepsBanner = (id: string): boolean => KEPT.some((kept) => id.startsWith(kept));
