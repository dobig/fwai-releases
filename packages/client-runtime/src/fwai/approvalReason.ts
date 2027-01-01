// fwai: why an agent asks for a permission, under what it asks for. Most agents write that in the
// user's language; Claude Code puts a fixed English line there when it has nothing to say.
import { askedSkill } from "@t3tools/shared/fwaiSkillApproval";
import { type M, msg } from "gt-i18n";

const FIXED = /^this (?:command )?requires approval\.?$/iu;

export const approvalReasonText = (reason: string, m: M): string =>
  FIXED.test(reason.trim()) || askedSkill(reason) !== null
    ? m(msg({ context: "why an agent asks for a permission" })`This needs your approval`)
    : reason;

/** The line over what a skill says of itself; null for any other permission. */
export const approvalSkillText = (reason: string | null | undefined, m: M): string | null => {
  const skill = askedSkill(reason);
  return skill === null ? null : m(msg`Wants to use the skill “${{ skill }}”`);
};
