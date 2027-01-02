// fwai: an approval to use a skill. Claude Code only sends what the skill says of itself, a page of
// English that does not name it, so the server puts the name in the request's reason, which no agent
// writes, and clients say it in the reader's language with that page folded under it.
const REASON = /^Use the skill: ([\w:./@-]{1,120})$/u;

export const skillReason = (skill: string): string => `Use the skill: ${skill}`;
export const askedSkill = (reason: string | null | undefined): string | null =>
  REASON.exec(reason ?? "")?.[1] ?? null;
